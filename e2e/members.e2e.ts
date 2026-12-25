import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign, newInvite, pickInRow, roleButton } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, homeStep, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";
import { lookFromAnotherTab } from "./lookScreens.ts";

/**
 * Role changes, removal and leaving in the browser
 * (docs/design/m2-campaigns.md, sections 5.5 and 8, Appendix F, and
 * section 12's Flows end to end and Narrow screens, as far as they
 * reach): a DM's role picker and its confirm steps, Remove with its box
 * for the shared invites, a removed member's device dropping the campaign
 * at its next tap and a narrowed one redrawing for the new role, a Player
 * leaving, and the last DM handing the campaign on as they leave. Every
 * screen and state is checked at 320, 360, 390 and 768 px with an
 * 80-character campaign name and 40-character display names, failing on
 * anything that overflows sideways, with 44 px targets on phones.
 * Members other than a campaign's maker are added as the owner.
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
const GONE = "This campaign isn't available to you. A DM may have removed you, or deleted it.";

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

// The file signs up about as many accounts as one address may in an hour.
beforeEach(clearLoopbackLimits);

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

/** The label of the element that has focus. */
async function focusedLabel(page: Page): Promise<string | null | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label"));
}

/** The tab shown again, which makes the page ask for its campaign. */
async function shownAgain(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { dispatchEvent(event: Event): boolean } }).document.dispatchEvent(new Event("visibilitychange")));
}

/** What this device keeps as the campaign `/` opens. */
function lastOpened(page: Page): Promise<string | null> {
  return page.evaluate(() => (globalThis as unknown as { localStorage: { getItem(k: string): string | null } }).localStorage.getItem("hoard.lastCampaign"));
}

/** Moves to another page of the campaign through the index, a tap that makes the shell ask for the campaign again. */
async function tapIndex(page: Page, size: Size, entry: string): Promise<void> {
  if (size.phone) {
    await page.getByRole("button", { name: "Menu" }).tap();
    await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: entry, exact: true }).tap();
  } else {
    await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: entry, exact: true }).click();
  }
}

async function roles(campaignId: string): Promise<Record<string, string>> {
  const { rows } = await db.query<{ display_name: string; role: string }>("select u.display_name, m.role from campaign_members m join users u on u.id = m.account_id where m.campaign_id = $1", [campaignId]);
  return Object.fromEntries(rows.map((r) => [r.display_name, r.role]));
}

async function revoked(inviteId: string): Promise<boolean> {
  return (await db.query<{ revoked: boolean }>("select revoked_at is not null as revoked from campaign_invites where id = $1", [inviteId])).rows[0]?.revoked === true;
}

describe("a DM's Members, end to end", () => {
  test("a role change both ways, seen on the member's device at its next tap, Remove with its box, seen on the removed device, and the last DM kept", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "viewer");
    const shared = await newInvite(server, bree, campaign.id);
    const forOne = await newInvite(server, bree, campaign.id, { role: "player", uses: 1, days: 7 });
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, bree);
    const corinDevice = await open(PHONE, `/c/${campaign.id}`, corin);
    const danaDevice = await open(PHONE, `/c/${campaign.id}`, dana);
    try {
      await corinDevice.page.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();
      const list = page.getByRole("region", { name: "Members" });
      await roleButton(list, "Dana").waitFor();
      // The DM's own list has the three roles and no Remove.
      await roleButton(list, "Bree").tap();
      const own = list.getByRole("group", { name: "Role of Bree", exact: true });
      assert.deepEqual(await own.getByRole("button").allTextContents(), ["PlayerReads what you share, writes their own notes.", "ViewerReads what the party reads.", "DMReads and changes everything, secrets too."]);
      assert.equal(await own.getByRole("button", { pressed: true }).textContent(), "DMReads and changes everything, secrets too.");
      await page.keyboard.press("Escape");
      await own.waitFor({ state: "detached" });
      assert.equal(await focusedLabel(page), "Role of Bree: DM");

      // Make DM, after its confirm step, whose question takes the focus.
      await pickInRow(list, "Corin", "DM");
      const makeDm = "Make Corin a DM? A DM reads and changes everything in this campaign, your secrets included, and can remove anyone.";
      await list.getByText(makeDm).waitFor();
      assert.equal(await focusedText(page), makeDm);
      await list.getByRole("button", { name: "Make DM" }).tap();
      // The row says it, where it stood, and a screen reader hears it.
      await list.getByRole("status").filter({ hasText: "Corin is now a DM." }).waitFor();
      assert.equal(await focusedLabel(page), "Role of Corin: DM");
      assert.equal((await roles(campaign.id)).Corin, "dm");
      // Corin's next tap redraws the shell for a DM: Day one is a DM's Home.
      await tapIndex(corinDevice.page, PHONE, "Members");
      await corinDevice.page.getByRole("region", { name: "Members" }).getByRole("button", { name: "Role of Bree: " }).waitFor();
      await tapIndex(corinDevice.page, PHONE, "Home");
      await homeStep(corinDevice.page, 1).line.waitFor();

      // From DM, with Cancel first, which leaves the role as it is and the focus on it.
      await pickInRow(list, "Corin", "Viewer");
      await list.getByText("Corin stops being a DM at once, and the invites Corin made stop working.").waitFor();
      await list.getByRole("button", { name: "Cancel" }).tap();
      await list.getByText("Corin stops being a DM at once").waitFor({ state: "detached" });
      assert.equal(await roleButton(list, "Corin").textContent(), "DM");
      assert.equal(await focusedLabel(page), "Role of Corin: DM");
      await pickInRow(list, "Corin", "Viewer");
      await list.getByRole("button", { name: "Change role" }).tap();
      await list.getByText("Corin is now a Viewer.").waitFor();
      assert.equal((await roles(campaign.id)).Corin, "viewer");
      await tapIndex(corinDevice.page, PHONE, "Members");
      const corinList = corinDevice.page.getByRole("region", { name: "Members" });
      await corinList.getByRole("listitem").filter({ hasText: "Corin" }).getByText("Viewer", { exact: true }).waitFor();
      // The page turns into a Viewer's, who picks no role, once the campaign is read again.
      await corinList.getByRole("button", { name: /^Role of / }).first().waitFor({ state: "detached" });
      await tapIndex(corinDevice.page, PHONE, "Home");
      await corinDevice.page.getByText(/^You're a Viewer, so you read what the party reads\. It's in the sections /).waitFor();

      // Remove, with its box: ticked to start, its words when unticked, and the words for an invite for one person.
      // What a removed member left is listed under the members, by name too.
      const danaRow = list.getByRole("listitem").filter({ hasText: "Dana", hasNotText: /·\suntil / });
      await pickInRow(list, "Dana", "Remove from campaign");
      await list.getByText("Remove Dana? Dana loses access to this campaign at once.").waitFor();
      assert.equal(await focusedText(page), "Remove Dana? Dana loses access to this campaign at once.");
      const box = list.getByLabel("Also end the shared invite, so the group link stops working. People who haven't joined yet will need a new one.");
      assert.equal(await box.isChecked(), true);
      await list.getByText("If Dana holds an invite for one person that still works, such as an unused email invite, it still lets Dana in.").waitFor();
      await box.tap();
      await list.getByText("Dana can come back through a shared invite that still works.").waitFor();
      await box.tap();
      await list.getByText("Dana can come back through a shared invite that still works.").waitFor({ state: "detached" });
      const after = list.getByRole("listitem").filter({ hasText: "Bree" });
      const place = async () => Math.round((await danaRow.boundingBox())!.y - (await after.boundingBox())!.y);
      const stood = await place();
      await danaRow.getByRole("button", { name: "Remove", exact: true }).tap();
      // The row keeps its place until the page is opened again, and says so where the role was.
      await danaRow.getByText("Removed", { exact: true }).waitFor();
      assert.equal(await focusedText(page), "RemovedDana is removed.");
      assert.equal(await place(), stood);
      assert.equal(await danaRow.getByRole("button").count(), 0);
      assert.deepEqual(await roles(campaign.id), { Bree: "dm", Corin: "viewer" });
      assert.equal(await revoked(shared.invite.id), true, "the shared invite ended");
      assert.equal(await revoked(forOne.invite.id), false, "the invite for one person stayed");
      // The shared invite's row says that it ended, and the shell counts one member fewer.
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByRole("listitem").filter({ hasText: "Player · 0 of 6 joined" }).getByText("No longer works", { exact: true }).waitFor();
      await live.getByRole("listitem").filter({ hasText: "Player · 0 of 1 joined" }).getByRole("button", { name: /^Revoke / }).waitFor();
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Lanterns of Vel, 2 members. Your campaigns" }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "Index" }).waitFor({ state: "hidden" });

      // Dana's device drops the campaign at its next tap.
      await tapIndex(danaDevice.page, PHONE, "Members");
      await danaDevice.page.getByText(GONE).waitFor();
      assert.equal(await lastOpened(danaDevice.page), null);

      // The last DM cannot step down: the step says why and offers only Cancel.
      await pickInRow(list, "Bree", "Player");
      await list.getByText("A campaign needs a DM. Make someone else a DM first.").waitFor();
      assert.equal(await list.getByRole("button", { name: "Change role" }).count(), 0);
      await list.getByRole("button", { name: "Cancel" }).tap();
      assert.equal(await roleButton(list, "Bree").textContent(), "DM");
      assert.equal((await roles(campaign.id)).Bree, "dm");
    } finally {
      await Promise.all([context.close(), corinDevice.context.close(), danaDevice.context.close()]);
    }
  });

  test("a DM steps down while another DM remains, and the page redraws for a Player at once", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "dm");
    await newInvite(server, bree, campaign.id);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, bree);
    try {
      const list = page.getByRole("region", { name: "Members" });
      await pickInRow(list, "Bree", "Player");
      await list.getByText("You stop being a DM at once, and the invites you made stop working.").waitFor();
      await list.getByRole("button", { name: "Change role" }).tap();
      await list.getByText("You're now a Player.").waitFor();
      // A Player's Members: the list alone, with each role as words.
      await page.getByRole("button", { name: "Invite people" }).waitFor({ state: "detached" });
      // The page turns into a Player's once the campaign is read again.
      await list.getByRole("button", { name: /^Role of / }).first().waitFor({ state: "detached" });
      await list.getByText("Player", { exact: true }).waitFor();
      assert.deepEqual(await roles(campaign.id), { Bree: "player", Corin: "dm" });
      assert.equal((await db.query("select 1 from campaign_invites where campaign_id = $1", [campaign.id])).rowCount, 0, "Bree's invites went first");
    } finally {
      await context.close();
    }
  });

  test("a DM made a Player elsewhere is told so when a change is refused, and the page redraws for a Player", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "dm");
    await addMember(campaign.id, dana.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, bree);
    try {
      const list = page.getByRole("region", { name: "Members" });
      await roleButton(list, "Dana").waitFor();
      // Corin makes Bree a Player after the page drew the roles as a DM has them.
      await db.query("update campaign_members set role = 'player' from users where users.id = campaign_members.account_id and users.email = $1 and campaign_id = $2", [bree.email, campaign.id]);
      await pickInRow(list, "Dana", "Viewer");
      const refused = page.waitForResponse((r) => r.url().endsWith("/role"));
      await list.getByRole("button", { name: "Change role" }).tap();
      assert.equal((await refused).status(), 403);
      await list.getByText("You're no longer a DM.").waitFor();
      assert.equal(await focusedText(page), "You're no longer a DM.");
      await page.getByRole("button", { name: "Invite people" }).waitFor({ state: "detached" });
      assert.equal(await list.getByRole("button", { name: /^Role of / }).count(), 0);
      await list.getByText("You're no longer a DM.").waitFor();
      assert.equal((await roles(campaign.id)).Dana, "player");
    } finally {
      await context.close();
    }
  });
});

describe("Leave campaign, end to end", () => {
  test("a Player leaves, and the last DM hands the campaign on as they leave, each landing on Your campaigns, which says so, with the campaign forgotten", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "viewer");
    const danaDevice = await open(PHONE, `/c/${campaign.id}/settings`, dana);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/settings`, bree);
    const corinDevice = await open(PHONE, `/c/${campaign.id}`, corin);
    try {
      // A Viewer leaves.
      const dCard = danaDevice.page.getByRole("region", { name: "Leave campaign" });
      await dCard.getByText("You lose access at once. To come back you need an invite that still works.").waitFor();
      assert.equal(await lastOpened(danaDevice.page), campaign.id);
      await dCard.getByRole("button", { name: "Leave campaign" }).tap();
      assert.equal(await focusedText(danaDevice.page), "Leave Lanterns of Vel? You lose access at once.", "the question has the focus, never the button that answers it");
      await dCard.getByRole("button", { name: "Leave", exact: true }).tap();
      await danaDevice.page.waitForURL(`${server.origin}/campaigns`);
      await danaDevice.page.getByText("You left Lanterns of Vel.").waitFor();
      assert.equal(await focusedText(danaDevice.page), "You left Lanterns of Vel.");
      assert.equal(await lastOpened(danaDevice.page), null);
      assert.equal(await danaDevice.page.getByRole("link", { name: /Lanterns of Vel/ }).count(), 0);

      // The last DM picks who runs it next, and the step refuses no pick.
      const card = page.getByRole("region", { name: "Leave campaign" });
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await card.getByText("You're the only DM. Pick who runs it next.").waitFor();
      const heir = card.getByLabel("Who runs it next", { exact: true });
      assert.match((await focusedText(page)) ?? "", /^Leave .+\? You're the only DM\. Pick who runs it next\.$/);
      await card.getByRole("button", { name: "Make DM and leave" }).tap();
      await card.locator("#leaveHeir-error").getByText("Pick who runs it next.").waitFor();
      // Dana left after this page read its members, and the step asks again when it opens, so only Corin is offered.
      await heir.locator("option", { hasText: "Dana" }).waitFor({ state: "detached" });
      assert.deepEqual(await heir.locator("option:not([disabled])").allTextContents(), ["Corin"]);
      await heir.selectOption({ label: "Corin" });
      await card.getByRole("button", { name: "Make DM and leave" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByText("You left Lanterns of Vel.").waitFor();
      assert.equal(await lastOpened(page), null);
      assert.deepEqual(await roles(campaign.id), { Corin: "dm" });

      // Corin now runs it alone: the next tap shows a DM's Home, and Settings says there is no one to hand it to.
      await tapIndex(corinDevice.page, PHONE, "Settings");
      const only = corinDevice.page.getByRole("region", { name: "Leave campaign" });
      await only.getByText("You're the only member, so there's no one to hand it to. Delete the campaign instead.").waitFor();
      assert.equal(await only.getByRole("button").count(), 0);
      await corinDevice.page.getByRole("region", { name: "Delete campaign" }).waitFor();
    } finally {
      await Promise.all([context.close(), danaDevice.context.close(), corinDevice.context.close()]);
    }
  });

  test("the last DM whose other DM left meanwhile is shown the picker when the server says so", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "dm");
    await addMember(campaign.id, dana.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/settings`, bree);
    try {
      const card = page.getByRole("region", { name: "Leave campaign" });
      // The page's own first read of the members answers before the step opens, so the read awaited below is the step's.
      await card.getByRole("button", { name: "Leave campaign" }).waitFor();
      await page.waitForLoadState("networkidle");
      // The step reads the members as it opens: Corin is still a DM in that answer.
      const listed = page.waitForResponse((r) => r.url().endsWith(`/api/campaigns/${campaign.id}/members`));
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await listed;
      await card.getByRole("button", { name: "Leave", exact: true }).waitFor();
      // Corin steps down elsewhere, so Bree is the last DM when Leave arrives, and only the refusal can say so.
      await db.query("update campaign_members set role = 'player' from users where users.id = campaign_members.account_id and users.email = $1 and campaign_id = $2", [corin.email, campaign.id]);
      const refused = page.waitForResponse((r) => r.url().endsWith(`/api/campaigns/${campaign.id}/leave`));
      await card.getByRole("button", { name: "Leave", exact: true }).tap();
      assert.equal((await refused).status(), 409);
      await card.getByText("You're the only DM. Pick who runs it next.").waitFor();
      await card.getByLabel("Who runs it next", { exact: true }).waitFor();
      assert.match((await focusedText(page)) ?? "", /^Leave .+\? You're the only DM\. Pick who runs it next\.$/);
      assert.equal(page.url(), `${server.origin}/c/${campaign.id}/settings`);
      assert.equal((await roles(campaign.id)).Bree, "dm");
    } finally {
      await context.close();
    }
  });

  test("the last DM whose member reads fail is told why Leave is refused, and Try again shows the picker", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}`, bree);
    try {
      // Every read of the members fails from the start, so the page never learns that Bree is the last DM.
      const members = `**/api/campaigns/${campaign.id}/members`;
      await page.route(members, (route) => route.fulfill({ status: 500, json: { error: "internal" } }));
      await page.goto(`${server.origin}/c/${campaign.id}/settings`);
      const card = page.getByRole("region", { name: "Leave campaign" });
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await card.getByText("Something went wrong. Try again in a moment.").waitFor();
      await card.getByRole("button", { name: "Try again" }).waitFor();
      // Without the members the step offers Leave, and the refusal itself says why, while the read it makes fails again.
      const refused = page.waitForResponse((r) => r.url().endsWith(`/api/campaigns/${campaign.id}/leave`));
      await card.getByRole("button", { name: "Leave", exact: true }).tap();
      assert.equal((await refused).status(), 409);
      await card.getByText("You're the only DM. Pick who runs it next.").waitFor();
      assert.equal(await focusedText(page), "You're the only DM. Pick who runs it next.");
      assert.equal(await card.getByLabel("Who runs it next", { exact: true }).count(), 0);
      await card.getByText("Something went wrong. Try again in a moment.").waitFor();

      // The reads recover: Try again shows the picker, whose question replaces the refusal's words and takes the focus.
      await page.unroute(members);
      await card.getByRole("button", { name: "Try again" }).tap();
      await card.getByLabel("Who runs it next", { exact: true }).waitFor();
      assert.match((await focusedText(page)) ?? "", /^Leave .+\? You're the only DM\. Pick who runs it next\.$/);
      await card.getByText("Something went wrong. Try again in a moment.").waitFor({ state: "detached" });
      assert.equal(await card.getByText("You're the only DM. Pick who runs it next.").count(), 1);
      await card.getByLabel("Who runs it next", { exact: true }).selectOption({ label: "Corin" });
      await card.getByRole("button", { name: "Make DM and leave" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      assert.deepEqual(await roles(campaign.id), { Corin: "dm" });
    } finally {
      await context.close();
    }
  });

  test("a DM whose member read fails as the step opens gets Try again, which hands focus to the question once the read answers", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "dm");
    const { context, page } = await open(PHONE, `/c/${campaign.id}`, bree);
    try {
      const members = `**/api/campaigns/${campaign.id}/members`;
      await page.route(members, (route) => route.fulfill({ status: 500, json: { error: "internal" } }));
      await page.goto(`${server.origin}/c/${campaign.id}/settings`);
      const card = page.getByRole("region", { name: "Leave campaign" });
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await card.getByRole("button", { name: "Try again" }).waitFor();
      await page.unroute(members);
      await card.getByRole("button", { name: "Try again" }).tap();
      await card.getByRole("button", { name: "Try again" }).waitFor({ state: "detached" });
      assert.equal(await focusedText(page), "Leave The Long Road? You lose access at once.");
      assert.equal(await card.getByLabel("Who runs it next", { exact: true }).count(), 0);
    } finally {
      await context.close();
    }
  });

  test("the last DM whose list still shows a DM who stepped down is told so by the refusal, though the list holds members", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "dm");
    await addMember(campaign.id, dana.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/settings`, bree);
    try {
      const card = page.getByRole("region", { name: "Leave campaign" });
      await card.getByRole("button", { name: "Leave campaign" }).waitFor();
      // The page's own read holds Corin as a DM. Every read after it fails.
      await page.waitForLoadState("networkidle");
      const members = `**/api/campaigns/${campaign.id}/members`;
      await page.route(members, (route) => route.fulfill({ status: 500, json: { error: "internal" } }));
      await db.query("update campaign_members set role = 'player' from users where users.id = campaign_members.account_id and users.email = $1 and campaign_id = $2", [corin.email, campaign.id]);
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await card.getByRole("button", { name: "Try again" }).waitFor();
      const refused = page.waitForResponse((r) => r.url().endsWith(`/api/campaigns/${campaign.id}/leave`));
      await card.getByRole("button", { name: "Leave", exact: true }).tap();
      assert.equal((await refused).status(), 409);
      await card.getByText("You're the only DM. Pick who runs it next.").waitFor();
      assert.equal(await focusedText(page), "You're the only DM. Pick who runs it next.");
      assert.equal(await card.getByLabel("Who runs it next", { exact: true }).count(), 0);

      await page.unroute(members);
      await card.getByRole("button", { name: "Try again" }).tap();
      await card.getByLabel("Who runs it next", { exact: true }).waitFor();
      assert.match((await focusedText(page)) ?? "", /^Leave .+\? You're the only DM\. Pick who runs it next\.$/);
      assert.deepEqual(await card.getByLabel("Who runs it next", { exact: true }).locator("option:not([disabled])").allTextContents(), ["Corin", "Dana"]);
      assert.equal((await roles(campaign.id)).Bree, "dm");
    } finally {
      await context.close();
    }
  });

  test("a DM alone whose campaign gains a member gets Leave campaign back, though the next read of the members fails", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/settings`, bree);
    try {
      const card = page.getByRole("region", { name: "Leave campaign" });
      const only = "You're the only member, so there's no one to hand it to. Delete the campaign instead.";
      await card.getByText(only).waitFor();
      await page.waitForLoadState("networkidle");
      // The page's own read of the members holds Bree alone. Corin joins, and every read of the members fails from here on.
      const members = `**/api/campaigns/${campaign.id}/members`;
      await page.route(members, (route) => route.fulfill({ status: 500, json: { error: "internal" } }));
      await addMember(campaign.id, corin.email, "player");
      const failed = page.waitForResponse((r) => r.url().endsWith(`/api/campaigns/${campaign.id}/members`));
      await shownAgain(page);
      assert.equal((await failed).status(), 500);
      await card.getByRole("button", { name: "Leave campaign" }).waitFor();
      assert.equal(await card.getByText(only).count(), 0, "a list read before the join says nothing of Corin");
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      await card.getByRole("button", { name: "Try again" }).waitFor();
      await page.unroute(members);
      await card.getByRole("button", { name: "Try again" }).tap();
      await card.getByRole("button", { name: "Try again" }).waitFor({ state: "detached" });
      assert.deepEqual(await card.getByLabel("Who runs it next", { exact: true }).locator("option:not([disabled])").allTextContents(), ["Corin"]);
    } finally {
      await context.close();
    }
  });

  test("a DM whose every other member left while Settings was open gets the only member's words, not an empty picker", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, bree, "The Long Road");
    await addMember(campaign.id, corin.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/settings`, bree);
    try {
      const card = page.getByRole("region", { name: "Leave campaign" });
      await card.getByRole("button", { name: "Leave campaign" }).waitFor();
      await page.waitForLoadState("networkidle");
      // Corin leaves, and the shell still counts two members, since nothing made it ask again.
      await db.query("delete from campaign_members using users where users.id = campaign_members.account_id and users.email = $1 and campaign_id = $2", [corin.email, campaign.id]);
      await card.getByRole("button", { name: "Leave campaign" }).tap();
      const only = "You're the only member, so there's no one to hand it to. Delete the campaign instead.";
      await card.getByText(only).waitFor();
      assert.equal(await focusedText(page), only);
      assert.equal(await card.getByRole("button").count(), 0);
      assert.equal(await card.getByLabel("Who runs it next", { exact: true }).count(), 0);
      assert.deepEqual(await roles(campaign.id), { Bree: "dm" });
    } finally {
      await context.close();
    }
  });
});

describe("narrow screens", () => {
  test("a short name has its role beside it, and a long one gives it the next line, on a 320 px phone at 130% (MEMBERS-FIRST-FABLE-4)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const campaign = await newCampaign(server, dm, longCampaignName());
    for (const displayName of ["Juniper", LONG_NAME]) await addMember(campaign.id, (await signedUpAccount(server, { displayName })).email, "player");
    const { context, page } = await open(WIDTHS[0], `/c/${campaign.id}/members`, dm);
    try {
      await lookFromAnotherTab(page, { scale: 130, easyFont: false });
      const rows = page.getByRole("region", { name: "Members" }).getByRole("listitem");
      /** How far a member's role stands under the middle of the name's first line, in the row's own px. */
      const under = async (name: string) => {
        const row = rows.filter({ hasText: name });
        const [words, role] = await Promise.all([row.getByText(name, { exact: true }).boundingBox(), row.getByRole("button", { name: /: (Player|DM)$/ }).boundingBox()]);
        return (role!.y + role!.height / 2 - words!.y) / 1.3;
      };
      await rows.filter({ hasText: "Juniper" }).waitFor();
      assert.ok(Math.abs((await under("Juniper")) - 10) <= 2, `Juniper's role stands ${await under("Juniper")} px under her name's top`);
      assert.ok((await under(LONG_NAME)) > 40, "a long name has the whole line");
      await layoutOk(page, WIDTHS[0], "members-130");
    } finally {
      await context.close();
    }
  });

  for (const size of WIDTHS) {
    test(`Members' roles, their confirm steps and Remove, and Settings' Leave campaign at ${size.width} px, with long names`, async () => {
      const name = longCampaignName();
      const dm = await signedUpAccount(server, { displayName: "Bree Ashgrove of the Long Name Guild Xyz" });
      const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: LONG_NAME });
      const campaign = await newCampaign(server, dm, name);
      await addMember(campaign.id, corin.email, "player");
      await newInvite(server, dm, campaign.id);
      await newInvite(server, dm, campaign.id, { role: "viewer", uses: 1, days: 7 });
      const { context, page } = await open(size, `/c/${campaign.id}/members`, dm);
      const asPlayer = await open(size, `/c/${campaign.id}/settings`, corin);
      try {
        const list = page.getByRole("region", { name: "Members" });
        await roleButton(list, LONG_NAME).waitFor();
        await page.getByRole("region", { name: "Invites that still work" }).getByText("Viewer · 0 of 1 joined").waitFor();
        await layoutOk(page, size, "members-dm");

        await pickInRow(list, LONG_NAME, "DM", (button) => press(size, button));
        await list.getByRole("button", { name: "Make DM" }).waitFor();
        await layoutOk(page, size, "members-make-dm");
        await press(size, list.getByRole("button", { name: "Cancel" }));

        await press(size, roleButton(list, LONG_NAME));
        await list.getByRole("group", { name: `Role of ${LONG_NAME}`, exact: true }).waitFor();
        await layoutOk(page, size, "members-roles");
        await page.keyboard.press("Escape");
        await pickInRow(list, LONG_NAME, "Remove from campaign", (button) => press(size, button));
        const box = list.getByRole("checkbox");
        await box.waitFor();
        await layoutOk(page, size, "members-remove-ticked");
        await press(size, box);
        await list.getByText(`${LONG_NAME} can come back through a shared invite that still works.`).waitFor();
        await layoutOk(page, size, "members-remove-unticked");
        await press(size, list.getByRole("button", { name: "Cancel" }));

        await pickInRow(list, dm.displayName, "Viewer", (button) => press(size, button));
        await list.getByText("A campaign needs a DM. Make someone else a DM first.").waitFor();
        await layoutOk(page, size, "members-last-dm");
        await press(size, list.getByRole("button", { name: "Cancel" }));

        await pickInRow(list, LONG_NAME, "Viewer", (button) => press(size, button));
        await press(size, list.getByRole("button", { name: "Change role" }));
        await list.getByRole("status").filter({ hasText: `${LONG_NAME} is now a Viewer.` }).waitFor();
        await layoutOk(page, size, "members-role-done");

        // Settings as a Viewer, asked for again as the tab shows, with Leave's step open.
        await shownAgain(asPlayer.page);
        const leaveCard = asPlayer.page.getByRole("region", { name: "Leave campaign" });
        await leaveCard.getByRole("button", { name: "Leave campaign" }).waitFor();
        await layoutOk(asPlayer.page, size, "settings-leave-viewer");
        await press(size, leaveCard.getByRole("button", { name: "Leave campaign" }));
        await leaveCard.getByRole("button", { name: "Leave", exact: true }).waitFor();
        await layoutOk(asPlayer.page, size, "settings-leave-step");

        // The last DM's step, with the picker and a refusal under it.
        await page.goto(`${server.origin}/c/${campaign.id}/settings`);
        const card = page.getByRole("region", { name: "Leave campaign" });
        await press(size, card.getByRole("button", { name: "Leave campaign" }));
        await press(size, card.getByRole("button", { name: "Make DM and leave" }));
        await card.locator("#leaveHeir-error").getByText("Pick who runs it next.").waitFor();
        await layoutOk(page, size, "settings-hand-over");

        // The only member of a campaign of their own.
        const solo = await newCampaign(server, dm, longCampaignName("Solo"));
        await page.goto(`${server.origin}/c/${solo.id}/settings`);
        await page.getByText("You're the only member, so there's no one to hand it to. Delete the campaign instead.").waitFor();
        await layoutOk(page, size, "settings-only-member");
      } finally {
        await Promise.all([context.close(), asPlayer.context.close()]);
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
