import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * The page's menu in the browser (docs/design/ux-pass.md, section 6): a
 * list of lines that hangs over the page, so opening it moves nothing. It
 * closes on Escape, on a tap beside it and on a phone's Back, and what a
 * line asks for opens right there. What the lines do is the matter of their
 * own suites (duplicate, preview, trash and covers).
 */

const PHONE = { width: 390, height: 844, phone: true } as const;
const LAPTOP = { width: 1280, height: 800, phone: false } as const;
type Size = typeof PHONE | typeof LAPTOP;

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let dm: TestAccount;
let campaign: string;

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
  dm = await signedUpAccount(server, { displayName: "Wren" });
  campaign = (await newCampaign(server, dm, "Lanterns of Vel")).id;
  for (const name of ["Bree", "Corin"]) await addMember(campaign, (await signedUpAccount(server, { email: newAddress(name.toLowerCase()), displayName: name })).email, "player");
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

/** A page with a Status, open for its DM. A phone's Back reaches the app through `CloseWatcher`, whose watchers `__watchers` holds, since no test can press that key. */
async function openPage(size: Size, title: string): Promise<{ context: BrowserContext; page: Page; menu: Locator; actions: Locator }> {
  const { sessionId } = (await (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${dm.cookie}` } })).json()) as { sessionId: string };
  const ask = (path: string, body: unknown) => fetch(`${server.origin}/api/campaigns/${campaign}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: sessionId }, body: JSON.stringify(body) });
  const made = ((await (await ask("/pages", { type: "person", title })).json()) as { page: PageAnswer }).page;
  assert.ok((await ask(`/pages/${made.id}/properties`, { fields: { status: "alive" } })).ok);
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, dm);
  await context.addInitScript(() => {
    const w = globalThis as unknown as { __watchers: unknown[]; CloseWatcher: unknown };
    w.__watchers = [];
    w.CloseWatcher = class {
      onclose = null;
      constructor() {
        w.__watchers.push(this);
      }
      destroy() {
        w.__watchers = w.__watchers.filter((one) => one !== this);
      }
    };
  });
  const page = await context.newPage();
  await page.goto(`${server.origin}/c/${campaign}/pages/${made.id}`);
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
  return { context, page, menu: page.getByRole("group", { name: "Page actions" }), actions: page.getByRole("button", { name: "Page actions" }) };
}

async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** The name of what has the focus. */
function focused(page: Page): Promise<string | null> {
  return page.locator(":focus").evaluate((el) => {
    const { getAttribute, textContent } = el as unknown as { getAttribute(name: string): string | null; textContent: string | null };
    return getAttribute.call(el, "aria-label") ?? textContent;
  });
}

const top = async (target: Locator) => (await target.boundingBox())?.y;

describe("the page's menu", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`lies over the page and moves nothing, and closes on Escape, a tap beside it and Back, at ${size.width} px`, async () => {
      const { context, page, menu, actions } = await openPage(size, `Mira ${size.width}`);
      try {
        const under = page.getByRole("button", { name: "Add text", exact: true });
        const before = await top(under);
        await press(size, actions);
        await menu.waitFor();
        assert.equal(await top(under), before, "nothing moves as it opens");
        assert.deepEqual(await menu.getByRole("button").allTextContents(), ["Preview as", "Add a cover…", "Duplicate", "Delete page"]);
        const lines = await menu.getByRole("button").evaluateAll((all) => all.map((el) => (el as unknown as { getBoundingClientRect(): { height: number } }).getBoundingClientRect().height));
        assert.deepEqual(lines, [44, 44, 44, 44]);
        await shots.take(page, `menu-${size.width}`, { fullPage: false });
        assert.deepEqual(await checkSideways(page), []);
        if (size.phone) assert.deepEqual(await checkTargets(page), []);

        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
        assert.equal(await focused(page), "Page actions", "Escape gives the focus back to its button");

        // By the keyboard its lines come right after its button.
        await page.keyboard.press("Enter");
        await menu.waitFor();
        await page.keyboard.press("Tab");
        assert.equal(await focused(page), "Preview as");
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Shift+Tab");
        await menu.waitFor({ state: "detached" });

        await press(size, actions);
        await menu.waitFor();
        await press(size, page.getByRole("textbox", { name: "Title" }));
        await menu.waitFor({ state: "detached" });

        await press(size, actions);
        await menu.waitFor();
        const at = page.url();
        assert.equal(await page.evaluate(() => (globalThis as unknown as { __watchers: unknown[] }).__watchers.length), 1);
        await page.evaluate(() => (globalThis as unknown as { __watchers: Array<{ onclose: () => void }> }).__watchers[0]!.onclose());
        await menu.waitFor({ state: "detached" });
        assert.equal(page.url(), at, "a phone's Back stays on the page");
        assert.equal(await page.evaluate(() => (globalThis as unknown as { __watchers: unknown[] }).__watchers.length), 0, "a closed menu takes no Back");
      } finally {
        await context.close();
      }
    });
  }

  test("Preview as opens its rows right under itself, all alike, and Change type its step only once another type is picked", async () => {
    const { context, page, menu, actions } = await openPage(PHONE, "Old Pym");
    try {
      await actions.tap();
      const preview = menu.getByRole("button", { name: "Preview as", exact: true });
      assert.equal(await preview.getAttribute("aria-expanded"), "false");
      await preview.tap();
      const rows = menu.getByRole("group", { name: "Preview as" }).getByRole("button");
      await rows.nth(2).waitFor();
      assert.equal(await preview.getAttribute("aria-expanded"), "true");
      assert.deepEqual(await rows.allTextContents(), ["Bree", "Corin", "A Viewer · what the party sees"]);
      const looks = await rows.evaluateAll((all) => all.map((el) => {
        const { backgroundColor, color, borderTopColor } = (globalThis as unknown as { getComputedStyle(el: unknown): Record<string, string> }).getComputedStyle(el);
        return [backgroundColor, color, borderTopColor].join(" ");
      }));
      assert.equal(new Set(looks).size, 1, "nobody looks chosen");
      const words = await menu.locator("button span:nth-child(2)").evaluateAll((all) => all.map((el) => Math.round((el as unknown as { getBoundingClientRect(): { x: number } }).getBoundingClientRect().x)));
      assert.equal(new Set(words).size, 1, "every line's words share one edge");
      await shots.take(page, "menu-preview-390", { fullPage: false });
      await preview.tap();
      await rows.first().waitFor({ state: "detached" });

      const type = menu.getByLabel("Change type", { exact: true });
      const change = menu.getByRole("button", { name: "Change type", exact: true });
      assert.equal(await change.count(), 0);
      await type.selectOption("place");
      await menu.getByText("Make Old Pym a Place? Status doesn't belong to a Place, so it's removed.").waitFor();
      await shots.take(page, "menu-type-390", { fullPage: false });
      await type.selectOption("person");
      await change.waitFor({ state: "detached" });
      await type.selectOption("place");
      await change.tap();
      await menu.waitFor({ state: "detached" });
      assert.equal(await focused(page), "Page actions");
    } finally {
      await context.close();
    }
  });

  test("a refusal that comes once the menu was closed opens it again, with the words under their line", async () => {
    const { context, page, menu, actions } = await openPage(LAPTOP, "Reeve Finch");
    try {
      let answer = (): void => undefined;
      const asked = new Promise<void>((resolve) => (answer = resolve));
      let sent = 0;
      await page.route("**/duplicate", async (route) => {
        sent++;
        await asked;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "busy" }) });
      });
      await actions.click();
      await menu.getByRole("button", { name: "Duplicate", exact: true }).click();
      await waitFor("the copy asked for", () => sent === 1 || null);
      await page.getByRole("textbox", { name: "Title" }).click();
      await menu.waitFor({ state: "detached" });
      answer();
      await menu.getByRole("status").waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Title" }).evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el), true, "and leaves the focus where it is");
    } finally {
      await context.close();
    }
  });
});
