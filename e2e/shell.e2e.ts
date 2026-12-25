import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, homeStep, launchChrome, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * The app's shell at the four widths docs/design/ux-pass.md names (rule 11),
 * 320 to 768 px, and at a 1280 px laptop this suite adds: the production
 * build served by the real server, as the image runs it, signed in to an
 * account made from an invite, on the Home of a campaign it made. Each
 * width takes a screenshot and fails when anything overflows its
 * container sideways.
 * Phones also need 44 px targets and 16 px fields (rule 10), and get the
 * index from a Menu button instead of at the side.
 *
 * `pnpm test:e2e` builds first, then starts and stops the server itself on
 * the port in E2E_PORT. It needs a database only tests use, named in
 * DATABASE_URL, and an installed Google Chrome, or a Chrome for Testing
 * build named in E2E_CHROME_PATH. Screenshots go to
 * E2E_SCREENSHOT_DIR, test-results/e2e-screenshots by default, numbered
 * after whatever is there so nothing is overwritten, and `0` takes none.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
  { width: 1280, height: 800, phone: false },
] as const;

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let account: TestAccount;
/** The account's campaign, made through its route, whose Home is Day one. */
let home: string;
const CAMPAIGN = "Lanterns of Vel";
/** The account's name, on its button in the header. */
const NAME = "Bree";
const consoles: ConsoleWatch[] = [];

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  account = await signedUpAccount(server, { displayName: NAME });
  home = `/c/${(await newCampaign(server, account, CAMPAIGN)).id}`;
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

async function open(size: (typeof WIDTHS)[number], path = home): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  const res = await page.goto(server.origin + path);
  assert.equal(res?.status(), 200);
  await page.getByRole("heading", { level: 1 }).waitFor();
  // Laid out in Inter, as every device draws it, rather than in the fallback font before it loads.
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  return { context, page };
}

for (const size of WIDTHS) {
  describe(`${size.width} px wide`, () => {
    test("Day one lays out with nothing overflowing sideways", async () => {
      const { context, page } = await open(size);
      try {
        await shots.take(page, `day-one-${size.width}`);
        assert.deepEqual(await checkSideways(page), []);
        assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), CAMPAIGN);
        for (const step of ["Invite your players", "Add who and what they'll meet first"]) await page.getByRole("heading", { name: step }).waitFor();
        assert.deepEqual([await homeStep(page, 1).line.getAttribute("aria-expanded"), await homeStep(page, 2).line.getAttribute("aria-expanded")], ["true", "false"], "only the next step is open");
        await page.getByRole("heading", { name: "Who sees what" }).waitFor();
        for (const words of ["Only you", "The party", "One player"]) assert.equal(await page.getByText(words, { exact: true }).count(), 1, words);
        assert.deepEqual(await page.locator('main [data-kind="main"]').allTextContents(), ["Make invite link"], "one yellow button, the next step's");
        // What was typed in a step is still there once its line was shut and opened again.
        const { line } = homeStep(page, 2);
        await line.click();
        await page.locator("#day-one-name").fill("Maren Vosk");
        assert.deepEqual(await page.locator('main [data-kind="main"]').allTextContents(), ["Make invite link"], "the later step's button is not yellow yet");
        await shots.take(page, `day-one-both-${size.width}`);
        assert.deepEqual(await checkSideways(page), []);
        await line.click();
        await page.locator("#day-one-name").waitFor({ state: "hidden" });
        await line.click();
        assert.equal(await page.locator("#day-one-name").inputValue(), "Maren Vosk");
        // Fields are 16 px or a little more everywhere, so a phone never zooms into one.
        for (const field of await page.locator("input, select").all()) {
          const letters = await field.evaluate((el) => parseFloat((globalThis as unknown as { getComputedStyle(e: unknown): { fontSize: string } }).getComputedStyle(el).fontSize));
          assert.ok(letters >= 16 && letters <= 16.2, `${letters} px`);
        }
      } finally {
        await context.close();
      }
    });

    if (size.phone) {
      test("the index opens from Menu, every target is 44 px, and a section opens from it", async () => {
        const { context, page } = await open(size);
        try {
          assert.deepEqual(await checkTargets(page), []);
          assert.equal(await page.getByRole("navigation", { name: "Campaign" }).count(), 0, "no index at the side");
          await page.getByRole("button", { name: "Menu" }).tap();
          const menu = page.getByRole("dialog", { name: "Index" });
          await menu.waitFor();
          // Once it has slid in from the edge.
          await waitFor("the sheet in place", async () => (await menu.boundingBox())?.x === 0);
          await shots.take(page, `menu-${size.width}`, { fullPage: false });
          assert.deepEqual(await checkSideways(page), []);
          assert.deepEqual(await checkTargets(page), []);
          const people = menu.getByRole("link", { name: /^People/ });
          assert.equal(await menu.getByRole("link", { name: /^Home/ }).getAttribute("aria-current"), "page");
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden" });
          await page.getByRole("button", { name: "Menu" }).tap();
          await people.tap();
          await page.waitForURL(`${server.origin}${home}/people`);
          await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
          await shots.take(page, `people-${size.width}`);
          assert.deepEqual(await checkSideways(page), []);
          assert.equal(await trail(page), "People", "a phone leaves the campaign out, whose home is in Menu");
          // The narrowest phones have no room for the account's name, so its first letter stands for it.
          const name = page.getByRole("banner").getByRole("button", { name: `Account: ${NAME}` });
          assert.equal(await name.textContent(), size.width < 360 ? [...NAME][0] : NAME);
        } finally {
          await context.close();
        }
      });
    } else {
      test("the index stands at the side with every type and its count", async () => {
        const { context, page } = await open(size);
        try {
          const index = page.getByRole("navigation", { name: "Campaign" });
          assert.equal(await page.getByRole("button", { name: "Menu" }).count(), 0);
          assert.equal(await index.getByRole("link", { name: /^Home/ }).getAttribute("aria-current"), "page");
          for (const type of ["Sessions", "Quests", "Characters", "People", "Places", "Factions", "Items", "Lore", "Bestiary", "Maps", "Handouts"]) {
            assert.equal(await index.getByRole("link", { name: `${type} 0 pages` }).count(), 1, type);
          }
          await index.getByRole("link", { name: /^Bestiary/ }).click();
          await page.getByRole("heading", { level: 1, name: "Bestiary" }).waitFor();
          assert.equal(await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: /^Bestiary/ }).getAttribute("aria-current"), "page");
          await shots.take(page, `bestiary-${size.width}`);
          assert.deepEqual(await checkSideways(page), []);
          // The campaign's name in the path goes to its Home, and where you are goes nowhere.
          assert.equal(await trail(page), `${CAMPAIGN} / Bestiary`);
          const steps = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link");
          assert.deepEqual(await steps.allTextContents(), [CAMPAIGN]);
          await steps.click();
          await waitFor("Home's path, which goes nowhere", async () => (await trail(page)) === `${CAMPAIGN} / Home` || null);
          assert.equal(await steps.count(), 0);
        } finally {
          await context.close();
        }
      });
    }
  });
}

describe("the menu across a resize", () => {
  test("a menu open as the screen widens is closed when it narrows again, and opens from Menu", async () => {
    const phone = WIDTHS[2];
    const { context, page } = await open(phone);
    try {
      const sheet = page.locator("dialog[data-hoard-sheet]");
      const menuButton = page.getByRole("button", { name: "Menu" });
      await menuButton.tap();
      await page.getByRole("dialog", { name: "Index" }).waitFor();
      await page.setViewportSize({ width: WIDTHS[3].width, height: phone.height });
      await menuButton.waitFor({ state: "detached" });
      await page.setViewportSize({ width: phone.width, height: phone.height });
      await menuButton.waitFor();
      // Two frames, so the sheet's own effect, which opens it, has run before the check.
      await page.evaluate(async () => {
        const win = globalThis as unknown as { requestAnimationFrame(f: () => void): void };
        for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => win.requestAnimationFrame(resolve));
      });
      assert.equal(await sheet.evaluate((el) => (el as unknown as { open: boolean }).open), false, "the menu stays closed");
      await menuButton.tap();
      await page.getByRole("dialog", { name: "Index" }).waitFor();
    } finally {
      await context.close();
    }
  });
});

/** A page the account makes in the campaign at `campaignPath`, through its route. */
async function newPage(campaignPath: string, type: string, title: string): Promise<string> {
  const session = ((await (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } })).json()) as { sessionId: string }).sessionId;
  const res = await fetch(`${server.origin}/api${campaignPath.replace(/^\/c\//, "/campaigns/")}/pages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: session },
    body: JSON.stringify({ type, title }),
  });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return `${campaignPath}/pages/${((await res.json()) as { page: { id: string } }).page.id}`;
}

/** Holds the browser's requests that `which` names while it is on, as a slow connection would, until `release()`. */
async function holdRequests(context: BrowserContext, which: (path: string, method: string) => boolean) {
  let on = false;
  const waiting: Array<() => void> = [];
  await context.route(`${server.origin}/api/**`, async (route) => {
    const req = route.request();
    if (on && which(new URL(req.url()).pathname, req.method())) await new Promise<void>((resolve) => waiting.push(resolve));
    // On to the context's other holds, which Playwright asks first to last registered, and then to the server.
    await route.fallback();
  });
  return {
    on: () => void (on = true),
    held: () => waiting.length,
    release() {
      on = false;
      for (const go of waiting.splice(0)) go();
    },
  };
}

/** The index's row marked as the one shown, or null. */
async function currentRow(page: Page): Promise<string | null> {
  const row = page.getByRole("navigation", { name: "Campaign" }).locator('[aria-current="page"]');
  return (await row.count()) === 0 ? null : ((await row.textContent()) ?? "").replace(/[\d,]+ pages?$/, "").trim();
}

async function trail(page: Page): Promise<string> {
  return ((await page.getByRole("navigation", { name: "Breadcrumb" }).textContent()) ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Records every breadcrumb and every marked index row the page draws from
 * now on, however briefly, for `drawn()` to read.
 */
async function recordShell(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Node = { textContent: string | null; querySelector(s: string): Node | null };
    const w = globalThis as unknown as { __drawn: string[]; document: Node & { body: unknown }; MutationObserver: new (f: () => void) => { observe(n: unknown, o: object): void } };
    w.__drawn = [];
    const note = () => {
      const crumbs = (w.document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent ?? "").replace(/\s+/g, " ").trim();
      const row = (w.document.querySelector('nav[aria-label="Campaign"] [aria-current="page"]')?.textContent ?? "").replace(/[\d,]+ pages?$/, "").trim();
      const seen = `${crumbs} | ${row}`;
      if (w.__drawn.at(-1) !== seen) w.__drawn.push(seen);
    };
    note();
    new w.MutationObserver(note).observe(w.document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

async function drawn(page: Page): Promise<string[]> {
  return page.evaluate(() => (globalThis as unknown as { __drawn: string[] }).__drawn);
}

/** Opens `path` in the app without a reload, as its links do. */
async function goInApp(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, path);
}

describe("the index while things load", () => {
  test("a page still loading keeps the section shown before it in the index and the breadcrumb, never Home or a bare /, and a campaign still loading keeps the index's column, so nothing moves over as they arrive", async () => {
    const mira = await newPage(home, "person", "Mira Vell");
    const saltmere = await newPage(home, "lore", "Saltmere");
    const gullRock = await newPage(home, "place", "Gull Rock");
    const laptop = WIDTHS[4];
    const context = await browser.newContext({ viewport: { width: laptop.width, height: laptop.height }, deviceScaleFactor: 2 });
    await useSession(context, server, account);
    const pageRead = await holdRequests(context, (path, method) => method === "GET" && /\/pages\/[0-9a-f-]{36}$/.test(path));
    const campaignRead = await holdRequests(context, (path, method) => method === "GET" && path === `/api${home.replace(/^\/c\//, "/campaigns/")}`);
    try {
      const page = await context.newPage();
      const watch = new ConsoleWatch();
      watch.attach(page);
      consoles.push(watch);
      await page.goto(`${server.origin}${home}/people`);
      await page.getByRole("heading", { level: 1, name: "People" }).waitFor();

      // From the list to a page of its type, and from it to a page of another type, never drawing Home or a bare "/".
      await recordShell(page);
      pageRead.on();
      await page.getByRole("main").getByRole("link", { name: /Mira Vell/ }).click();
      await waitFor("the page's read held", () => pageRead.held() > 0);
      await shots.take(page, "index-page-loading-1280", { fullPage: false });
      assert.equal(await currentRow(page), "People", "the list's section stays marked");
      assert.equal(await trail(page), `${CAMPAIGN} / People`, "the breadcrumb names the section and no page yet");
      assert.deepEqual(await checkCrumbs(page), []);
      pageRead.release();
      await waitFor("Mira Vell's crumb", async () => (await trail(page)) === `${CAMPAIGN} / People / Mira Vell`);
      assert.equal(await currentRow(page), "People");
      pageRead.on();
      await goInApp(page, saltmere);
      await waitFor("the page's read held", () => pageRead.held() > 0);
      assert.equal(await currentRow(page), "People", "the page before keeps its section until the next says its type");
      assert.equal(await trail(page), `${CAMPAIGN} / People`, "and its title goes at once");
      pageRead.release();
      await waitFor("Saltmere's crumb", async () => (await trail(page)) === `${CAMPAIGN} / Lore / Saltmere`);
      assert.equal(await currentRow(page), "Lore");
      const seen = await drawn(page);
      assert.deepEqual(
        seen.filter((d) => d.endsWith("| Home") || d.includes("/ |") || d.endsWith("/")),
        [],
        `drawn: ${JSON.stringify(seen)}`,
      );

      // A page gone, or one that failed to load, marks and names no section.
      await goInApp(page, `${home}/pages/${crypto.randomUUID()}`);
      await page.getByText("This page isn't available. It may have been deleted.").waitFor();
      assert.equal(await currentRow(page), null, "a gone page marks no section");
      assert.equal(await trail(page), CAMPAIGN);
      await goInApp(page, saltmere);
      await waitFor("Lore marked", async () => (await currentRow(page)) === "Lore");
      await context.route(`${server.origin}/api${mira.replace(/^\/c\//, "/campaigns/")}`, (route) => route.abort());
      await goInApp(page, mira);
      await page.getByRole("button", { name: "Try again" }).waitFor();
      assert.equal(await currentRow(page), null, "a page that failed to load marks no section");
      assert.equal(await trail(page), CAMPAIGN);
      // A page opened after it marks nothing until it says its type, not Lore from before the failure.
      pageRead.on();
      await goInApp(page, gullRock);
      await waitFor("the page's read held", () => pageRead.held() > 0);
      assert.equal(await currentRow(page), null, "nothing marked while the next page loads");
      assert.equal(await trail(page), CAMPAIGN);
      pageRead.release();
      await waitFor("Places marked", async () => (await currentRow(page)) === "Places");
      await goInApp(page, mira);
      await page.getByRole("button", { name: "Try again" }).waitFor();
      await context.unroute(`${server.origin}/api${mira.replace(/^\/c\//, "/campaigns/")}`);
      // Try again keeps the page failed until its answer, so nothing is marked while it loads again.
      pageRead.on();
      await page.getByRole("button", { name: "Try again" }).click();
      await waitFor("the page's read held", () => pageRead.held() > 0);
      assert.equal(await currentRow(page), null, "nothing marked while the failed page loads again");
      assert.equal(await trail(page), CAMPAIGN);
      pageRead.release();
      await waitFor("People marked", async () => (await currentRow(page)) === "People");
      // The browser logs the 404 and the two aborted reads these asked for, and nothing else may log.
      const asked = watch.errors.filter((e) => e.startsWith("Failed to load resource"));
      assert.equal(asked.length, 3, asked.join("\n"));
      watch.errors.splice(0, watch.errors.length, ...watch.errors.filter((e) => !asked.includes(e)));

      // A page opened fresh marks no section until it says its type.
      pageRead.on();
      await page.goto(`${server.origin}${mira}`);
      await waitFor("the page's read held", () => pageRead.held() > 0);
      await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: /^People/ }).waitFor();
      assert.equal(await currentRow(page), null, "nothing marked, Home least of all");
      assert.equal(await trail(page), CAMPAIGN);
      pageRead.release();
      await waitFor("People marked", async () => (await currentRow(page)) === "People");

      // A campaign opened fresh keeps the index's column while it loads.
      campaignRead.on();
      await page.goto(`${server.origin}${saltmere}`);
      await waitFor("the campaign's read held", () => campaignRead.held() > 0);
      const loading = await page.locator("main").boundingBox();
      assert.equal(await page.getByRole("navigation", { name: "Campaign" }).getAttribute("aria-busy"), "true");
      await shots.take(page, "index-campaign-loading-1280", { fullPage: false });
      campaignRead.release();
      await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: /^Lore/ }).waitFor();
      const loaded = await page.locator("main").boundingBox();
      assert.ok(loading && loaded && loading.x === loaded.x && loaded.x >= 256, `the main column stays put (${loading?.x} then ${loaded?.x})`);
    } finally {
      await context.close();
    }
  });

  test("on a phone a page still loading draws no empty step in the breadcrumb, and the account's button stays at the right", async () => {
    const phone = WIDTHS[2];
    const odo = await newPage(home, "person", "Odo Lark");
    const context = await browser.newContext({ viewport: { width: phone.width, height: phone.height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await useSession(context, server, account);
    const pageRead = await holdRequests(context, (path, method) => method === "GET" && /\/pages\/[0-9a-f-]{36}$/.test(path));
    try {
      const page = await context.newPage();
      const watch = new ConsoleWatch();
      watch.attach(page);
      consoles.push(watch);
      pageRead.on();
      await page.goto(`${server.origin}${odo}`);
      await waitFor("the page's read held", () => pageRead.held() > 0);
      await page.getByRole("button", { name: "Menu" }).waitFor();
      const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
      assert.equal(await crumbs.count(), 1, "the breadcrumb keeps its place");
      assert.equal(await crumbs.locator("li, [aria-current]").count(), 0, "with no step in it");
      const button = await page.getByRole("banner").getByRole("button").last().boundingBox();
      assert.ok(button && button.x + button.width > phone.width - 24, `the account's button is at the right (${JSON.stringify(button)})`);
      pageRead.release();
      await waitFor("the page's crumb", async () => (await trail(page)) === "People / Odo Lark");
    } finally {
      await context.close();
    }
  });

  test("a wheel over the index that reaches its end leaves the page where it was", async () => {
    const short = { width: 1280, height: 420 };
    const context = await browser.newContext({ viewport: short, deviceScaleFactor: 2 });
    await useSession(context, server, account);
    try {
      const page = await context.newPage();
      const watch = new ConsoleWatch();
      watch.attach(page);
      consoles.push(watch);
      // Members, whose invite form comes open for a DM alone and is longer than the window.
      await page.goto(`${server.origin}${home}/members`);
      await page.getByRole("button", { name: "Make invite", exact: true }).waitFor();
      const tall = await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { scrollHeight: number } } }).document.documentElement.scrollHeight);
      assert.ok(tall > short.height + 200, `the page scrolls (${tall} px)`);
      await page.mouse.move(100, 200);
      for (let i = 0; i < 12; i++) {
        await page.mouse.wheel(0, 200);
        await sleep(40);
      }
      await sleep(400);
      const where = await page.evaluate(() => {
        const w = globalThis as unknown as { scrollY: number; document: { querySelector(s: string): { firstElementChild: { scrollTop: number } } } };
        return { page: w.scrollY, index: w.document.querySelector('nav[aria-label="Campaign"]').firstElementChild.scrollTop };
      });
      assert.ok(where.index > 0, "the index scrolled");
      assert.equal(where.page, 0, "the page did not");
    } finally {
      await context.close();
    }
  });

  test("on a phone the index slides in, follows a finger pulling it back toward the edge, springs back when let go short, closes when let go past a third of its width, and a pull that starts on a link opens nothing", async () => {
    const phone = WIDTHS[2];
    const { context, page } = await open(phone);
    try {
      const sheet = page.getByRole("dialog", { name: "Index" });
      await page.getByRole("button", { name: "Menu" }).tap();
      await sheet.waitFor();
      assert.match(await sheet.evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { transitionProperty: string } }).getComputedStyle(el).transitionProperty), /transform/, "it slides");
      await waitFor("the sheet in place", async () => (await sheet.boundingBox())?.x === 0);
      await shots.take(page, `index-open-${phone.width}`, { fullPage: false });
      const people = await sheet.getByRole("link", { name: /^People/ }).boundingBox();
      assert.ok(people);
      const cdp = await context.newCDPSession(page);
      const y = people.y + people.height / 2;
      const drag = async (from: number, to: number, stepMs: number) => {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
        for (let x = from; x >= to; x -= 10) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
          await sleep(stepMs);
        }
      };
      // Each finger rests before it lifts. One lifted while it moves is a flick, and Chrome on Linux and ChromeOS takes a
      // tap soon after a flick as one that stops its scroll, with no click, so Menu tapped next could open nothing.
      // Chrome counts a finger still for 80 ms before it lifts as stopped.
      const lift = async () => {
        await sleep(150);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      const url = page.url();

      // A short, slow pull from People's row: the sheet follows, then springs back, and People does not open.
      await drag(200, 140, 60);
      const mid = await sheet.boundingBox();
      assert.ok(mid && mid.x <= -50 && mid.x >= -70, `the sheet follows the finger (${mid?.x})`);
      await shots.take(page, `index-mid-pull-${phone.width}`, { fullPage: false });
      await lift();
      await waitFor("the sheet back in place", async () => (await sheet.boundingBox())?.x === 0);
      await sleep(300);
      assert.equal(await sheet.isVisible(), true, "still open");
      assert.equal(page.url(), url, "the pull opened nothing");

      // A pull barely past the slop, which a browser can still take for a tap, opens nothing either.
      await drag(200, 188, 60);
      await lift();
      await sleep(400);
      assert.equal(page.url(), url, "a short pull opened nothing");
      assert.equal(await sheet.isVisible(), true);
      // A mouse clicks and selects as it always has, and never pulls.
      await page.mouse.move(200, y);
      await page.mouse.down();
      await page.mouse.move(100, y, { steps: 8 });
      assert.equal((await sheet.boundingBox())?.x, 0, "a mouse does not pull");
      await page.mouse.up();

      // A pull let go short, or one the browser cancels, holds back no later click: Enter on a link, Space on Close, a
      // mouse click and a finger's tap all act.
      const cancelled = async () => {
        await drag(200, 140, 40);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
        await waitFor("the sheet back in place", async () => (await sheet.boundingBox())?.x === 0);
      };
      const short = async () => {
        await drag(200, 140, 60);
        await lift();
        await waitFor("the sheet back in place", async () => (await sheet.boundingBox())?.x === 0);
        await sleep(300);
      };
      const reopen = async () => {
        await page.goto(server.origin + home);
        await page.getByRole("button", { name: "Menu" }).tap();
        await waitFor("the sheet in place", async () => (await sheet.boundingBox())?.x === 0);
      };
      for (const pull of [short, cancelled]) {
        await pull();
        await sheet.getByRole("link", { name: /^Places/ }).focus();
        await page.keyboard.press("Enter");
        await page.waitForURL(`${server.origin}${home}/places`);
        await reopen();
        await pull();
        await sheet.getByRole("button", { name: "Close" }).focus();
        await page.keyboard.press("Space");
        await sheet.waitFor({ state: "hidden" });
        await reopen();
        await pull();
        await sheet.getByRole("link", { name: /^Items/ }).click();
        await page.waitForURL(`${server.origin}${home}/items`);
        await reopen();
        // And a finger's tap soon after is a tap.
        await pull();
        await sheet.getByRole("link", { name: /^Maps/ }).tap();
        await page.waitForURL(`${server.origin}${home}/maps`);
        await reopen();
      }

      // Past a third of its width, it closes.
      await drag(280, 120, 30);
      await lift();
      // A finger that lands on it while it slides out starts no new pull, so it goes on out.
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y }] });
      for (const x of [190, 170]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
      assert.ok(((await sheet.boundingBox())?.x ?? 0) < -100, "it goes on out from where the finger let go");
      await lift();
      await sheet.waitFor({ state: "hidden" });
      assert.equal(page.url(), url);
      await shots.take(page, `index-closed-${phone.width}`, { fullPage: false });
      // And opens again in place.
      await page.getByRole("button", { name: "Menu" }).tap();
      await waitFor("the sheet in place", async () => (await sheet.boundingBox())?.x === 0);
    } finally {
      await context.close();
    }
  });

  test("on a phone Back closes the index and stays on the page, and no step of the history is left where it was closed by hand, a page was opened from it or it was open as the page loaded again", async () => {
    const { context, page } = await open(WIDTHS[2], "/campaigns");
    const [first, people] = [server.origin + home, `${server.origin}${home}/people`];
    try {
      await page.locator(`main a[href="${home}"]`).first().tap();
      await page.waitForURL(first);
      const sheet = page.getByRole("dialog", { name: "Index" });
      const opened = async () => {
        await page.getByRole("button", { name: "Menu" }).tap();
        await waitFor("the sheet in place", async () => (await sheet.boundingBox())?.x === 0);
        // The sheet takes no press for the moment that a second tap on Menu would come in.
        await sleep(600);
      };
      // The browser steps back from a sheet that Back didn't close in a moment of its own.
      const step = () => page.evaluate(() => (globalThis as unknown as { history: { state: { sheet?: true } | null } }).history.state?.sheet);
      const closed = async (stands: string) => {
        await sheet.waitFor({ state: "hidden" });
        await waitFor("the page's own step", async () => (await step()) === undefined);
        assert.equal(page.url(), stands);
      };
      await opened();
      await page.goBack();
      await closed(first);

      await opened();
      await sheet.getByRole("link", { name: /^People/ }).tap();
      await page.waitForURL(people);
      await page.goBack();
      await closed(first);
      await page.goForward();
      await page.waitForURL(people);

      await opened();
      await sheet.getByRole("button", { name: "Close" }).tap();
      await closed(people);
      // Forward comes to the shut sheet's step, and is taken back from it. Every step back after it still counts.
      await page.goForward();
      await closed(people);
      await opened();
      await page.reload();
      await closed(people);
      await page.getByRole("button", { name: "Menu" }).waitFor();
      await page.goBack();
      await closed(first);
      await page.goBack();
      await page.waitForURL(`${server.origin}/campaigns`);
    } finally {
      await context.close();
    }
  });
});

describe("the checks themselves", () => {
  test("a row too wide for its card fails the sideways check", async () => {
    const { context, page } = await open(WIDTHS[0]);
    try {
      const found = await page.evaluate(() => {
        const doc = (globalThis as unknown as { document: { querySelector(s: string): { append(n: unknown): void } | null; createElement(t: string): { textContent: string; style: Record<string, string> } } }).document;
        const wide = doc.createElement("div");
        wide.textContent = "A row far too wide for a phone";
        wide.style.width = "600px";
        doc.querySelector("main section")?.append(wide);
      });
      assert.equal(found, undefined);
      const problems = await checkSideways(page);
      assert.ok(problems.some((p) => p.includes("A row far too wide for a phone")), problems.join("\n"));
    } finally {
      await context.close();
    }
  });
});

describe("the build's notices", () => {
  test("the built app serves CREDITS.md as the repository has it, the icons' license included", async () => {
    const res = await fetch(`${server.origin}/CREDITS.md`);
    assert.equal(res.status, 200);
    const served = await res.text();
    assert.equal(served, readFileSync(new URL("../CREDITS.md", import.meta.url), "utf8"));
    assert.match(served, /## Interface icons[\s\S]*ISC License[\s\S]*Cole Bemis/);
  });

  test("the built app serves the licenses of the packages bundled into it", async () => {
    const res = await fetch(`${server.origin}/LICENSES.md`);
    assert.equal(res.status, 200);
    const served = await res.text();
    for (const name of ["react", "react-dom", "scheduler"]) assert.match(served, new RegExp(`## ${name} - .*\\(MIT\\)`), name);
    assert.match(served, /Permission is hereby granted, free of charge/);
  });
});

describe("the page's protections", () => {
  test("without Turnstile no script can make a Trusted Types policy but ProseMirror's clipboard one, not even a permissive default", async () => {
    // A context of its own, unwatched, since the refusal is reported as a console error.
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(server.origin);
      const made = await page.evaluate(() => {
        const factory = (globalThis as unknown as { trustedTypes: { createPolicy(name: string, rules: object): unknown } }).trustedTypes;
        return ["default", "hoard-turnstile", "evil"].map((name) => {
          try {
            factory.createPolicy(name, { createHTML: (text: string) => text });
            return `${name} made`;
          } catch {
            return `${name} refused`;
          }
        });
      });
      assert.deepEqual(made, ["default refused", "hoard-turnstile refused", "evil refused"]);
    } finally {
      await context.close();
    }
  });

  test("the page arrives with the Content Security Policy, and no page logged an error or a warning", async () => {
    const res = await fetch(server.origin);
    assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self';.*require-trusted-types-for 'script'; trusted-types ProseMirrorClipboard$/);
    for (const watch of consoles) {
      assert.deepEqual(watch.errors, []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
