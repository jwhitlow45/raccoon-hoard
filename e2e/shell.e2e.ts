import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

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
 * E2E_PORT (3200 by default). It needs the dev Postgres (DATABASE_URL,
 * default the docker compose one) and an installed Google Chrome, or a
 * Chrome for Testing build named in E2E_CHROME_PATH. Screenshots go to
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
const consoles: ConsoleWatch[] = [];

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  account = await signedUpAccount(server);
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
        for (const step of ["Invite your players", "Add who and what they'll meet first", "Plan session 1"]) await page.getByRole("heading", { name: step }).waitFor();
        await page.getByRole("heading", { name: "Who sees what" }).waitFor();
        for (const words of ["Only you", "The party", "One player"]) assert.equal(await page.getByText(words, { exact: true }).count(), 1, words);
        assert.equal(await page.getByRole("button", { name: "Make invite link" }).count(), 1, "one primary action");
        // Fields are 16 px everywhere, so a phone never zooms into one.
        for (const field of await page.locator("input, select").all()) assert.equal(await field.evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { fontSize: string } }).getComputedStyle(el).fontSize), "16px");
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
          assert.match((await page.getByRole("navigation", { name: "Breadcrumb" }).textContent()) ?? "", /^Lanterns of Vel\s\/\sPeople$/);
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
