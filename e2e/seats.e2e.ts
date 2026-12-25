import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, pageHeaders, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign, pickInRow, roleButton } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * Departures and held seats in the browser (docs/design/m3-pages.md,
 * section 5.11, D-261202-30, Appendix G, and section 12's Flows end to end
 * and Narrow screens for them). A Player makes an only-me page the DM
 * never sees, and Leave says what becomes of it, with its box, which
 * frees the seat as they go. A Player who owns none sees no box. Remove
 * says what becomes of a removed member's only-me pages without saying
 * whether there are any. Members shows a DM the seats held for members
 * who left, and **Delete now** frees one after its warning, in an
 * open and an archived campaign, while a Player sees none. Every screen
 * and state is checked at 320, 360, 390 and 768 px with an 80-character
 * campaign name and 40-character display names.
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
  // A DM here makes campaigns at each width, past the default 5 a day.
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
  return { context, page };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m3f-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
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

async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

/** An only-me page the Player makes through its route. */
async function ownPage(account: TestAccount, campaignId: string, title: string): Promise<void> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ type: "person", title }),
  });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
}

/** Leaves through the route, as another device of the member would. */
async function leave(account: TestAccount, campaignId: string): Promise<void> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/leave`, { method: "POST", headers: await pageHeaders(server, account), body: "{}" });
  if (res.status !== 204) throw new Error(`a leave answered ${res.status}: ${await res.text()}`);
}

/** The account's departure from the campaign, read as the owner: whether one is there and whether its seat was freed. */
async function departure(campaignId: string, email: string): Promise<{ freed: boolean } | null> {
  const { rows } = await db.query<{ freed: boolean }>("select d.freed_at is not null as freed from page_owner_departures d join users u on u.id = d.account_id where d.campaign_id = $1 and u.email = $2", [campaignId, email]);
  return rows[0] ?? null;
}

/**
 * Whether the account's seat is free: its departure marked freed, or
 * already gone. The e2e server keeps the production cleanup times, so the
 * purge that runs a minute after it starts can delete a freed departure
 * before the test reads it. A seat still held is never purged that soon.
 */
async function seatFreed(campaignId: string, email: string): Promise<boolean> {
  const found = await departure(campaignId, email);
  return found === null || found.freed;
}

const HELD = (name: string) => new RegExp(`^${name} ·\\suntil [A-Z][a-z]{2} \\d{1,2}(, \\d{4})?$`);

describe("departures, end to end", () => {
  test("a Player's only-me page stays theirs: the DM never sees it, Leave says what becomes of it, and its box frees the seat as they go", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "player");
    await ownPage(corin, campaign.id, "Corin's secret contact");
    const dm = await open(PHONE, `/c/${campaign.id}/people`, bree);
    const asCorin = await open(PHONE, `/c/${campaign.id}/settings`, corin);
    const asDana = await open(PHONE, `/c/${campaign.id}/settings`, dana);
    try {
      await dm.page.getByRole("heading", { level: 1, name: "People" }).waitFor();
      await dm.page.getByRole("main").getByText("0 pages", { exact: true }).waitFor();
      assert.equal(await dm.page.getByText("Corin's secret contact").count(), 0, "the DM never sees a Player's only-me page");

      // A Player who owns no only-me page here sees no box.
      const danaCard = asDana.page.getByRole("region", { name: "Leave campaign" });
      await danaCard.getByRole("button", { name: "Leave campaign" }).tap();
      await danaCard.getByRole("button", { name: "Leave", exact: true }).waitFor();
      assert.equal(await danaCard.getByRole("checkbox").count(), 0);
      assert.equal(await danaCard.getByText("only you can read here").count(), 0);

      const card = asCorin.page.getByRole("region", { name: "Leave campaign" });
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await card.getByText("Your private page here is kept for 30 days, so it's there if you come back. A DM can delete it sooner.").waitFor();
      const box = card.getByRole("checkbox", { name: "Delete my private pages here now" });
      assert.equal(await box.isChecked(), false, "the box starts unticked");
      await box.tap();
      assert.equal(await box.isChecked(), true);
      await card.getByRole("button", { name: "Leave", exact: true }).tap();
      await asCorin.page.waitForURL(`${server.origin}/campaigns`);
      await asCorin.page.getByText("You left Lanterns of Vel.").waitFor();
      assert.equal(await seatFreed(campaign.id, corin.email), true, "the box freed the seat");

      // Dana leaves without a box, so her seat stays held, and the DM's Members lists hers alone.
      await danaCard.getByRole("button", { name: "Leave", exact: true }).tap();
      await asDana.page.waitForURL(`${server.origin}/campaigns`);
      assert.deepEqual(await departure(campaign.id, dana.email), { freed: false });
      await dm.page.goto(`${server.origin}/c/${campaign.id}/members`);
      const list = dm.page.getByRole("region", { name: "Members" });
      await list.getByText("This person left or was removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.").waitFor();
      assert.match(((await list.getByText(/·\suntil/).textContent()) ?? "").trim(), HELD("Dana"));
      assert.equal(await list.getByText(/^Corin ·\suntil/).count(), 0, "a freed seat holds nothing");
    } finally {
      await Promise.all([dm.context.close(), asCorin.context.close(), asDana.context.close()]);
    }
  });

  test("Remove says what becomes of the removed member's pages and seat, and a DM frees held seats in an open and an archived campaign, which a Player never sees", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const eli = await signedUpAccount(server, { email: newAddress("eli"), displayName: "Eli" });
    const campaign = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "player");
    await addMember(campaign.id, eli.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, bree);
    try {
      const list = page.getByRole("region", { name: "Members" });
      await roleButton(list, "Corin").waitFor();
      const corinRow = list.getByRole("listitem").filter({ hasText: "Corin" });
      await pickInRow(list, "Corin", "Remove from campaign");
      await list.getByText("Any pages only Corin can read here are deleted 30 days after the removal, unless Corin rejoins. Until then Corin counts toward the member limit.").waitFor();
      await corinRow.getByRole("button", { name: "Remove", exact: true }).tap();
      await corinRow.getByText("Removed", { exact: true }).waitFor();
      await list.getByText("This person left or was removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.").waitFor();
      assert.match(((await list.getByText(/·\suntil/).textContent()) ?? "").trim(), HELD("Corin"));

      // Delete now, after its question, with Cancel first.
      await list.getByRole("button", { name: "Delete now" }).tap();
      const warning = "Delete anything Corin kept private here? This can't be undone. Corin then no longer counts toward the member limit.";
      await list.getByText(warning).waitFor();
      assert.equal(await focusedText(page), warning);
      // One step shows at a time: a member's Remove closes the seat's step, and the seat's closes Remove's again.
      const eliRow = list.getByRole("listitem").filter({ hasText: "Eli" });
      await pickInRow(list, "Eli", "Remove from campaign");
      await list.getByText(warning).waitFor({ state: "detached" });
      await list.getByRole("button", { name: "Delete now" }).tap();
      await list.getByText(warning).waitFor();
      assert.equal(await eliRow.getByRole("button", { name: "Remove", exact: true }).count(), 0, "the seat's step closed Remove's");
      await list.getByRole("button", { name: "Cancel" }).tap();
      await list.getByText(warning).waitFor({ state: "detached" });
      assert.deepEqual(await departure(campaign.id, corin.email), { freed: false });
      await list.getByRole("button", { name: "Delete now" }).tap();
      await list.getByRole("button", { name: "Delete for good" }).tap();
      await list.getByText("Anything Corin kept private here is deleted.").waitFor();
      assert.equal(await focusedText(page), "Anything Corin kept private here is deleted.");
      await list.getByText(/^This person left or was removed/).waitFor({ state: "detached" });
      assert.equal(await seatFreed(campaign.id, corin.email), true);

      // A Player sees no held seat, and in an archived campaign the DM still frees one.
      await leave(dana, campaign.id);
      const asEli = await open(PHONE, `/c/${campaign.id}/members`, eli);
      try {
        await asEli.page.getByRole("region", { name: "Members" }).getByText("Eli").waitFor();
        assert.equal(await asEli.page.getByText(/ left or (was|were) removed/).count(), 0);
        assert.equal(await asEli.page.getByRole("button", { name: "Delete now" }).count(), 0);
      } finally {
        await asEli.context.close();
      }
      const archived = await fetch(`${server.origin}/api/campaigns/${campaign.id}/archive`, { method: "POST", headers: await pageHeaders(server, bree), body: "{}" });
      assert.equal(archived.status, 200);
      await page.reload();
      await list.getByText("This person left or was removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.").waitFor();
      await list.getByRole("button", { name: "Delete now" }).tap();
      await list.getByRole("button", { name: "Delete for good" }).tap();
      await list.getByText("Anything Dana kept private here is deleted.").waitFor();
      await waitFor("Dana's seat freed", () => seatFreed(campaign.id, dana.email));
    } finally {
      await context.close();
    }
  });
});

describe("narrow screens", () => {
  for (const size of WIDTHS) {
    test(`Members' held seats and their step, Remove's words, and Leave with its box at ${size.width} px, with long names`, async () => {
      await clearLoopbackLimits();
      const dm = await signedUpAccount(server, { displayName: "Bree Ashgrove of the Long Name Guild Xyz" });
      const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: LONG_NAME });
      const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana Ashgrove of the Long Name Guild Xyz" });
      const eli = await signedUpAccount(server, { email: newAddress("eli"), displayName: "Eli" });
      const campaign = await newCampaign(server, dm, longCampaignName());
      await addMember(campaign.id, corin.email, "player");
      await addMember(campaign.id, dana.email, "player");
      await addMember(campaign.id, eli.email, "player");
      for (let i = 0; i < 12; i++) await ownPage(eli, campaign.id, `Eli's page ${i + 1}`);
      await leave(dana, campaign.id);
      const { context, page } = await open(size, `/c/${campaign.id}/members`, dm);
      const asEli = await open(size, `/c/${campaign.id}/settings`, eli);
      try {
        const list = page.getByRole("region", { name: "Members" });
        await list.getByText("This person left or was removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.").waitFor();
        await layoutOk(page, size, "members-held-seat");

        const corinRow = list.getByRole("listitem").filter({ hasText: LONG_NAME });
        await pickInRow(list, LONG_NAME, "Remove from campaign", (button) => press(size, button));
        await list.getByText(`Any pages only ${LONG_NAME} can read here are deleted 30 days after the removal`, { exact: false }).waitFor();
        await layoutOk(page, size, "members-remove-pages");
        await press(size, corinRow.getByRole("button", { name: "Remove", exact: true }));
        await list.getByText("These people left or were removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.").waitFor();
        await layoutOk(page, size, "members-held-seats");

        await press(size, list.getByRole("button", { name: "Delete now" }).first());
        await list.getByRole("button", { name: "Delete for good" }).waitFor();
        await layoutOk(page, size, "members-free-step");
        await press(size, list.getByRole("button", { name: "Delete for good" }));
        await list.getByText(/^Anything .* kept private here is deleted\.$/).waitFor();
        await layoutOk(page, size, "members-seat-freed");

        const card = asEli.page.getByRole("region", { name: "Leave campaign" });
        await press(size, card.getByRole("button", { name: "Leave campaign" }));
        await card.getByText("Your 12 private pages here are kept for 30 days, so they're there if you come back. A DM can delete them sooner.").waitFor();
        await press(size, card.getByRole("checkbox", { name: "Delete my private pages here now" }));
        await layoutOk(asEli.page, size, "settings-leave-box");
      } finally {
        await Promise.all([context.close(), asEli.context.close()]);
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
