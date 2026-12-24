import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * **Duplicate** in the browser (docs/design/m4-audiences.md, sections 5.6
 * and 8, Appendix C, and section 12's Flows end to end and Narrow screens
 * for commit 6). A DM opens the page's menu, which lists **Duplicate**
 * first, on a page with an 80-character title, a mention and a Location,
 * and the copy opens with "… (copy) is added.", only for the DMs, its
 * link and its Location naming the same page. Each state is checked at
 * 320, 360 and 390 px, by taps, and at 768 and 1,280 px, for sideways
 * overflow, cut breadcrumbs and, on the phone, targets under 44 px. Then a
 * DM's last typing goes into the copy, a DM who leaves the page while it
 * copies stays where she went and gets one copy however often the menu
 * opened meanwhile, a Player's copy of her own page
 * stays only hers and meets her cap with New page's words, and a Player
 * reading a page shared with her has no menu to copy it from. axe-core is
 * not a dependency of this app, so these checks and the controls'
 * accessible names, which every step finds them by, stand for an automated
 * accessibility scan. Every page records each `securitypolicyviolation`
 * and console error, which the last test fails on.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };
/** Every width section 8 names (section 12, Narrow screens). */
const SIZES: readonly Size[] = [{ width: 320, height: 640, phone: true }, { width: 360, height: 740, phone: true }, PHONE, { width: 768, height: 1024, phone: false }, LAPTOP];

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];
const watched: Page[] = [];
const seenViolations: string[] = [];

/** A Player's cap at its least but one, so a copy meets it. */
const PAGES_PER_PLAYER = 2;

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { NEW_CAMPAIGNS_PER_DAY: "50", PAGES_PER_PLAYER: String(PAGES_PER_PLAYER) } });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

const RECORD_VIOLATIONS = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI + " " + (e.sample || "")));
`;

async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  watched.push(page);
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return { context, page };
}

async function done(context: BrowserContext): Promise<void> {
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    const found = await page.evaluate(() => (globalThis as unknown as { __violations: string[] }).__violations).catch(() => []);
    for (const v of found) seenViolations.push(`${page.url()}: ${v}`);
  }
  await context.close();
}

/** The layout checks, after a numbered screenshot. */
async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m4f-${name}-${size.width}`, { fullPage: true });
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) {
    // A link inside a sentence is as tall as its line, as WCAG 2.5.8 allows for inline links.
    const inline = await page.locator(".hoard-editor a, .hoard-body a").allTextContents();
    const small = (await checkTargets(page)).filter((p) => !inline.some((text) => p.startsWith(`<a> "${text.trim().slice(0, 40)}"`)));
    assert.deepEqual(small, [], `${name} at ${size.width} px`);
  }
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function api(account: TestAccount, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${server.origin}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

async function ok(res: Response): Promise<void> {
  if (res.status !== 200) throw new Error(`answered ${res.status}: ${await res.text()}`);
}

/** A title of exactly 80 characters, the longest a title may be, ending in a letter. */
function longTitle(prefix: string): string {
  const title = `${prefix} the Harbormaster of Saltmere and Keeper of the Drowned Bells of the Lantern Road Vellmoor`.slice(0, 80);
  return title.endsWith(" ") ? `${title.slice(0, 79)}s` : title;
}

/** The copy's title for an 80-character one: its first 73 code points, trimmed, and " (copy)" (section 5.6). */
function copyOf(title: string): string {
  return `${[...title].slice(0, 73).join("").trimEnd()} (copy)`;
}

function editorOf(page: Page): Locator {
  return page.getByRole("textbox", { name: "Page text" });
}

/** Waits for the editor's chunk and the page's lock, as a writer sees the page once it has loaded. */
async function editorReady(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

/** The page's menu, open. */
async function pageActions(page: Page, size: Size): Promise<Locator> {
  await press(size, page.getByRole("button", { name: "Page actions" }));
  const group = page.getByRole("group", { name: "Page actions" });
  await group.getByRole("button", { name: "Duplicate", exact: true }).waitFor();
  return group;
}

/** The page's link rows, read as the owner, each with its part and its target. */
async function linkRows(pageId: string): Promise<Array<{ part: string; target: string | null }>> {
  const { rows } = await db.query<{ source_part: string; target_page_id: string | null }>("select source_part, target_page_id from page_links where source_page_id = $1 order by source_part", [pageId]);
  return rows.map((r) => ({ part: r.source_part, target: r.target_page_id }));
}

/** The page's ID in the address. */
function openedId(page: Page): string {
  const id = /\/pages\/([0-9a-f-]{36})$/.exec(new URL(page.url()).pathname)?.[1];
  assert.ok(id, page.url());
  return id;
}

describe("Duplicate, end to end", () => {
  for (const size of SIZES) {
    test(`a DM duplicates a page with an 80-character title, a mention and a Location from its menu, and the copy opens only for the DMs, at ${size.width} px`, async () => {
      await clearLoopbackLimits();
      const dm = await signedUpAccount(server, { displayName: "Ash" });
      const bree = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, longCampaignName());
      await addMember(campaign.id, bree.email, "player");
      const docks = await newPage(dm, campaign.id, "place", "The Docks");
      const title = longTitle(`Mira ${size.width}`);
      const mira = await newPage(dm, campaign.id, "person", title);
      const handle = crypto.randomUUID();
      await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Met at " }, { type: "pageMention", attrs: { link: handle, text: "The Docks" } }, { type: "text", text: " at dawn." }] }] }, newLinks: { [handle]: docks.id } }));
      await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/properties`, { fields: { location: [{ pageId: docks.id }], status: "alive" } }));
      // Shared with Bree, which the copy does not take.
      await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/audience`, { audience: "chosen", readers: [(await db.query<{ id: string }>("select id from users where email = $1", [bree.email])).rows[0]!.id] }));

      const { context, page } = await open(size, `/c/${campaign.id}/pages/${mira.id}`, dm);
      try {
        await editorReady(page);
        const group = await pageActions(page, size);
        // Section 8's order for a DM: Preview as, Add a cover while the page has none (docs/design/m4b-covers.md, section 8),
        // Duplicate, Change type, whose button waits for another type, Delete page.
        assert.deepEqual(await group.getByRole("button").allTextContents(), ["Preview as", "Add a cover…", "Duplicate", "Delete page"]);
        await layoutOk(page, size, "duplicate-menu");

        await press(size, group.getByRole("button", { name: "Duplicate", exact: true }));
        const copied = copyOf(title);
        await page.getByRole("status").filter({ hasText: `${copied} is added.` }).waitFor();
        await waitFor("the copy's address", () => openedId(page) !== mira.id);
        const copyId = openedId(page);
        await editorReady(page);
        assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), copied);
        await page.getByRole("button", { name: "Who sees this page: Only you", exact: true }).waitFor();
        // Its mention and its Location name The Docks, and the original is as it was.
        await editorOf(page).locator("a.hoard-mention-link", { hasText: "The Docks" }).waitFor();
        assert.deepEqual(await linkRows(copyId), [
          { part: "body", target: docks.id },
          { part: "location", target: docks.id },
        ]);
        const { rows } = await db.query<{ audience: string; readers: number; history: number }>("select audience, cardinality(readers)::int as readers, (select count(*)::int from reveals r where r.page_id = p.id) as history from pages p where id = $1", [copyId]);
        assert.deepEqual(rows[0], { audience: "dms", readers: 0, history: 0 });
        await layoutOk(page, size, "duplicate-done");

        // The line goes once the reader moves on, and coming back says nothing.
        await page.goBack();
        await waitFor("the original", () => openedId(page) === mira.id);
        await editorReady(page);
        assert.equal(await page.getByRole("status").filter({ hasText: "is added." }).count(), 0);
        await page.goForward();
        await waitFor("the copy", () => openedId(page) === copyId);
        await editorReady(page);
        assert.equal(await page.getByRole("status").filter({ hasText: "is added." }).count(), 0);
      } finally {
        await done(context);
      }
    });
  }

  test("what a DM typed just before Duplicate goes into the copy", async () => {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const campaign = await newCampaign(server, dm, longCampaignName());
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      await editorReady(page);
      await editorOf(page).focus();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.type("Typed just before the copy");
      // At once, before the body's pause has passed.
      const group = await pageActions(page, LAPTOP);
      await group.getByRole("button", { name: "Duplicate", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Session notes (copy) is added." }).waitFor();
      await editorReady(page);
      await editorOf(page).getByText("Typed just before the copy").waitFor();
      const { rows } = await db.query<{ body: unknown }>("select body from pages where id = $1", [openedId(page)]);
      assert.ok(JSON.stringify(rows[0]?.body).includes("Typed just before the copy"));
    } finally {
      await done(context);
    }
  });

  test("a DM who leaves the page while its last writes go stays where she went, and the copy is still made, once however often the menu opens", async () => {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const campaign = await newCampaign(server, dm, longCampaignName());
    const notes = await newPage(dm, campaign.id, "lore", "Harbor notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      await editorReady(page);
      // The title's write is held at the network, so the copy waits for it while the reader moves on.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**/api/campaigns/${campaign.id}/pages/${notes.id}/properties`, async (route) => {
        await held;
        await route.continue();
      });
      const title = page.getByRole("textbox", { name: "Title" });
      await title.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" revised");
      const group = await pageActions(page, LAPTOP);
      await group.getByRole("button", { name: "Duplicate", exact: true }).click();
      // While it copies, the button keeps its word and turns, a screen reader hears it, and the menu's other buttons do nothing.
      const busy = group.getByRole("button", { name: "Duplicate", exact: true }).and(page.locator('[aria-busy="true"]'));
      await busy.waitFor();
      assert.equal(await busy.getAttribute("aria-disabled"), null, "busy is not off");
      await page.locator("[data-hoard-working]").filter({ hasText: "Duplicating" }).waitFor({ state: "attached" });
      assert.equal(await group.getByRole("button", { name: "Delete page", exact: true }).isDisabled(), true);
      const preview = group.getByRole("button", { name: "Preview as", exact: true });
      assert.equal(await preview.isDisabled(), true, "no preview starts under a copy");
      const colorOf = (el: unknown) => (globalThis as unknown as { getComputedStyle(e: unknown): { color: string } }).getComputedStyle(el).color;
      assert.equal(await preview.locator("svg").last().evaluate(colorOf), await preview.evaluate(colorOf), "its arrow is as dim as its words");
      const type = group.getByLabel("Change type", { exact: true });
      assert.equal(await type.isDisabled(), true, "nor another type");
      const [words, arrow] = await type.evaluate((el) => {
        const drawn = (globalThis as unknown as { getComputedStyle(e: unknown): { color: string; backgroundImage: string } }).getComputedStyle(el);
        const [r, g, b] = drawn.color.match(/\d+/g)!.map(Number) as [number, number, number];
        return [`#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`, decodeURIComponent(drawn.backgroundImage)];
      });
      assert.ok(arrow!.toLowerCase().includes(`stroke="${words}"`), `its arrow is as dim as its words, ${words}: ${arrow}`);
      // The menu closed and opened again still shows the copy busy, and a second tap asks for no second copy.
      await page.getByRole("button", { name: "Page actions" }).click();
      await group.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Page actions" }).click();
      await busy.waitFor();
      assert.equal(await group.getByRole("button", { name: "Delete page", exact: true }).isDisabled(), true);
      await busy.click({ force: true });

      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
      const went = `/c/${campaign.id}/lore`;
      await waitFor("the Lore list", () => new URL(page.url()).pathname === went);
      release();
      const copy = await waitFor("the copy", async () => (await db.query<{ id: string }>("select id from pages where campaign_id = $1 and title = $2", [campaign.id, "Harbor notes revised (copy)"])).rows[0]);
      await sleep(500);
      assert.equal(new URL(page.url()).pathname, went, "the copy does not pull the reader to it");
      assert.equal(await page.getByRole("status").filter({ hasText: "is added." }).count(), 0);
      assert.notEqual(copy.id, notes.id);
      assert.equal((await db.query("select 1 from pages where campaign_id = $1 and title like '%(copy)'", [campaign.id])).rowCount, 1, "one copy");
    } finally {
      await done(context);
    }
  });

  test("a Player's copy of her own page stays only hers, her next one meets her cap with New page's words, and a page shared with her has no menu", async () => {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, longCampaignName());
    await addMember(campaign.id, bree.email, "player");
    const shared = await newPage(dm, campaign.id, "place", "The Docks");
    await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${shared.id}/audience`, { audience: "party" }));
    const mine = await newPage(bree, campaign.id, "lore", "Bree's notes");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${mine.id}`, bree);
    try {
      await editorReady(page);
      await press(PHONE, (await pageActions(page, PHONE)).getByRole("button", { name: "Duplicate", exact: true }));
      await page.getByRole("status").filter({ hasText: "Bree's notes (copy) is added." }).waitFor();
      await editorReady(page);
      await page.getByText("Only me", { exact: true }).first().waitFor();
      const { rows } = await db.query<{ audience: string; owner: string }>("select p.audience, u.email as owner from pages p join users u on u.id = p.owner_id where p.id = $1", [openedId(page)]);
      assert.deepEqual(rows[0], { audience: "author", owner: bree.email });

      // Her cap is 2 here, which the copy filled.
      const group = await pageActions(page, PHONE);
      await press(PHONE, group.getByRole("button", { name: "Duplicate", exact: true }));
      await group.getByText(`You have ${PAGES_PER_PLAYER} pages only you can read in this campaign, the most this server allows. Delete some you no longer need, and delete them for good from the trash.`).waitFor();
      await sleep(100);
      assert.equal((await db.query("select 1 from pages where campaign_id = $1 and owner_id is not null", [campaign.id])).rowCount, PAGES_PER_PLAYER);
      await layoutOk(page, PHONE, "duplicate-refused");

      // A page shared with her reads with no menu, so nothing offers to copy it.
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${shared.id}`);
      await page.getByRole("heading", { name: "The Docks" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Page actions" }).count(), 0);
    } finally {
      await done(context);
    }
  });
});

describe("Duplicate's protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning but the refused copy's", () => {
    assert.ok(watched.length >= 7, "the suite watched its pages");
    assert.deepEqual(seenViolations, []);
    // Chrome logs every answer of 400 or more as a failed resource, such as the 409 of the copy past a Player's cap.
    const refusedCopy = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/duplicate\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !refusedCopy.test(e)), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
