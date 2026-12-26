import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, holdClock, launchChrome, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";
import { lookFromAnotherTab } from "./lookScreens.ts";

/**
 * The page's menu in the browser (docs/design/ux-pass.md, section 6): a
 * list of lines that hangs over the page, so opening it moves nothing. It
 * closes on Escape, on a tap beside it and on a phone's Back, and what a
 * line asks for opens right there. What the lines do is the matter of their
 * own suites (duplicate, preview, trash and covers).
 */

const SMALL = { width: 320, height: 640, phone: true } as const;
const PHONE = { width: 390, height: 844, phone: true } as const;
const LAPTOP = { width: 1280, height: 800, phone: false } as const;
type Size = { readonly width: number; readonly height: number; readonly phone: boolean };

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

/** How far the last of the three dots stands from the column's edge, where **Saved** under them ends: 0 on it, more inside it. */
async function dotsFromEdge(page: Page, actions: Locator): Promise<number> {
  // The drawing leaves 3 of its 24 units empty at its side.
  const dots = await actions.locator("svg").evaluate((el) => {
    const box = (el as unknown as { getBoundingClientRect(): { right: number; width: number } }).getBoundingClientRect();
    return box.right - (box.width * 3) / 24;
  });
  const saved = (await page.getByRole("status", { name: "Autosave" }).boundingBox())!;
  return Math.round((saved.x + saved.width - dots) * 10) / 10;
}

const top = async (target: Locator) => (await target.boundingBox())?.y;

describe("the page's menu", () => {
  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`lies over the page and moves nothing, and closes on Escape, a tap beside it and Back, at ${size.width} px`, async () => {
      const { context, page, menu, actions } = await openPage(size, `Mira ${size.width}`);
      try {
        const under = page.getByRole("button", { name: "Add text", exact: true });
        const before = await top(under);
        assert.equal(await dotsFromEdge(page, actions), 0, "the dots stand on the column's edge");
        await press(size, actions);
        await menu.waitFor();
        assert.equal(await dotsFromEdge(page, actions), 0, "open they stand where they stood");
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

  /** The middle of the button that says who sees the page, which the open menu lies over. */
  const under = async (page: Page, menu: Locator): Promise<{ x: number; y: number }> => {
    const box = (await page.getByRole("button", { name: /^Who sees this page/ }).boundingBox())!;
    const over = (await menu.boundingBox())!;
    // As far to its right as both reach.
    const at = { x: Math.min(box.x + box.width, over.x + over.width) - 8, y: box.y + box.height / 2 };
    assert.ok(at.x > Math.max(box.x, over.x) && at.y > over.y && at.y < over.y + over.height, `the menu lies over it: ${JSON.stringify([box, over])}`);
    return at;
  };

  for (const { how, closes } of [
    // The browser tells of it by an event, during which React draws at once.
    {
      how: "a phone's Back closed it",
      closes: (page: Page) =>
        page.evaluate(() => {
          const back = new EventTarget();
          back.addEventListener("close", () => (globalThis as unknown as { __watchers: Array<{ onclose: () => void }> }).__watchers[0]!.onclose());
          back.dispatchEvent(new Event("close"));
        }),
    },
    { how: "a screen reader took the focus elsewhere", closes: (page: Page) => page.getByRole("textbox", { name: "Title" }).evaluate((el) => (el as unknown as { focus(): void }).focus()) },
  ])
    test(`a tap where the menu stood counts right after ${how}`, async () => {
      const { context, page, menu, actions } = await openPage(PHONE, "Fen Finch");
      try {
        await holdClock(page);
        await actions.tap();
        await menu.waitFor();
        await pastDoubleTap(page);
        const at = await under(page, menu);
        await closes(page);
        await menu.waitFor({ state: "detached" });
        await page.touchscreen.tap(at.x, at.y);
        await page.getByRole("dialog").waitFor();
      } finally {
        await context.close();
      }
    });

  for (const answer of ["changed", "refused"] as const)
    test(`a tap where the menu stood counts right after Change type closed it, and a type that was ${answer} leaves ${answer === "changed" ? "no menu" : "its step to press again"}`, async () => {
      const { context, page, menu, actions } = await openPage(PHONE, `Moss Finch ${answer}`);
      try {
        let answered = (): void => undefined;
        const held = new Promise<void>((resolve) => (answered = resolve));
        await page.route("**/type", async (one) => {
          await held;
          if (answer === "changed") await one.continue();
          else await one.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: "storage_full" }) });
        });
        await holdClock(page);
        await actions.tap();
        await menu.getByLabel("Change type", { exact: true }).selectOption("place");
        await pastDoubleTap(page);
        const change = menu.getByRole("button", { name: "Change type", exact: true });
        const sent = page.waitForRequest("**/type");
        await change.tap();
        await sent;
        assert.equal(await change.getAttribute("aria-busy"), "true");
        const list = menu.getByLabel("Change type", { exact: true });
        // Its list takes no other choice until the answer, by a finger, a key or a screen reader, and keeps the focus.
        await list.focus();
        for (const key of ["ArrowDown", "l"]) await page.keyboard.press(key);
        const reached = await list.evaluate((el) => {
          type List = { value: string; dispatchEvent(e: Event): void; getBoundingClientRect(): { x: number; y: number; width: number; height: number } };
          const own = el as unknown as List;
          const box = own.getBoundingClientRect();
          own.value = "lore";
          own.dispatchEvent(new Event("change", { bubbles: true }));
          return (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): unknown } }).document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el;
        });
        const holdsFocus = () => list.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el);
        assert.deepEqual([reached, await list.inputValue(), await holdsFocus()], [false, "place", true]);
        const at = await under(page, menu);
        // The answer comes later than the press, whose own moment the page counts by a timer.
        await pastDoubleTap(page);
        answered();
        if (answer === "changed") {
          await menu.waitFor({ state: "detached" });
          await page.touchscreen.tap(at.x, at.y);
          await page.getByRole("dialog").waitFor();
        } else {
          await menu.getByRole("status").waitFor();
          assert.equal(await change.getAttribute("aria-busy"), null);
          assert.deepEqual([await list.inputValue(), await holdsFocus()], ["place", true]);
          await list.selectOption("lore");
          assert.equal(await list.inputValue(), "lore");
        }
      } finally {
        await context.close();
      }
    });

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
      assert.deepEqual((await rows.allTextContents()).map((words) => words.replaceAll("\u00a0", " ")), ["Bree", "Corin", "A Viewer · what the party sees"]);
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

  test("Change type's list stands at the end of its line, or fills a line of its own from the words' edge where a small phone's large letters leave no room", async () => {
    const { context, page, menu, actions } = await openPage({ ...PHONE, width: 320 }, "Quill Finch");
    try {
      const boxes = async () => {
        await actions.tap();
        const list = menu.getByLabel("Change type", { exact: true });
        await list.selectOption("place");
        const [words, own, question, step] = await Promise.all([menu.locator("label").getByText("Change type", { exact: true }).boundingBox(), list.boundingBox(), menu.getByText(/^Make Quill Finch a Place/).filter({ visible: true }).boundingBox(), menu.getByRole("button", { name: "Change type", exact: true }).boundingBox()]);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
        assert.ok(Math.abs(own!.x + own!.width - step!.x - step!.width) <= 1, `the list ends where the button under it does: ${JSON.stringify([own, step])}`);
        return { words: words!, list: own!, question: question! };
      };
      const beside = await boxes();
      assert.ok(Math.abs(beside.list.width - 120) <= 0.5, `${beside.list.width} px wide`);
      assert.ok(beside.list.x > beside.words.x + beside.words.width && beside.list.y < beside.words.y);
      await lookFromAnotherTab(page, { scale: 130, easyFont: true });
      const under = await boxes();
      assert.ok(under.list.y > under.words.y, "on its own line");
      assert.ok(Math.abs(under.list.x - under.words.x) <= 1 && Math.abs(under.question.x - under.words.x) <= 1, JSON.stringify(under));
      assert.ok(under.list.width >= under.question.width, "it fills the line");
    } finally {
      await context.close();
    }
  });

  /** Holds the answers of a route until `answer()`, which refuses every one of them. */
  async function refuses(page: Page, route: string): Promise<{ asked: () => Promise<true>; answer: () => void }> {
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let sent = 0;
    await page.route(route, async (one) => {
      sent++;
      await answered;
      await one.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: "storage_full" }) });
    });
    return { asked: () => waitFor(`a request to ${route}`, () => sent > 0 || null), answer };
  }

  const pickType = async (menu: Locator, type: string) => {
    await menu.getByLabel("Change type", { exact: true }).selectOption(type);
    await menu.getByRole("button", { name: "Change type", exact: true }).click();
  };

  test("a refusal that comes once the menu was closed opens it again, each action's for itself, with the words under their line", async () => {
    const { context, page, menu, actions } = await openPage(LAPTOP, "Reeve Finch");
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      const kept = () => title.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el);
      const copy = await refuses(page, "**/duplicate");
      await actions.click();
      await menu.getByRole("button", { name: "Duplicate", exact: true }).click();
      await copy.asked();
      await title.click();
      await menu.waitFor({ state: "detached" });
      copy.answer();
      await menu.getByRole("status").waitFor();
      assert.equal(await kept(), true, "and leaves the focus where it is");

      // The copy's refusal still stands under its line as the type's comes.
      const type = await refuses(page, "**/type");
      await pickType(menu, "place");
      await type.asked();
      await title.click();
      await menu.waitFor({ state: "detached" });
      type.answer();
      await menu.waitFor();
      assert.equal(await menu.getByRole("status").count(), 2);
      assert.equal(await kept(), true);
    } finally {
      await context.close();
    }
  });

  test("a type that has changed leaves the focus where somebody went meanwhile, and a menu they opened again as it is", async () => {
    const { context, page, menu, actions } = await openPage(LAPTOP, "Wick Finch");
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      let answer = (): void => undefined;
      await page.route("**/type", async (one) => {
        await new Promise<void>((resolve) => (answer = resolve));
        await one.continue();
      });
      const change = async (to: string) => {
        const type = page.waitForRequest("**/type");
        await actions.click();
        await pickType(menu, to);
        await type;
        await title.click();
        await menu.waitFor({ state: "detached" });
      };
      const changed = async (section: string) => {
        answer();
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByText(section).waitFor();
        await sleep(300);
      };
      await change("place");
      await changed("Places");
      assert.equal(await focused(page), "Title");
      assert.equal(await menu.count(), 0);

      await change("lore");
      await actions.click();
      // Picked again while the first change is still out, the page has the type by the time it could be confirmed.
      await menu.getByLabel("Change type", { exact: true }).selectOption("lore");
      await menu.getByRole("button", { name: "Change type", exact: true }).waitFor();
      await changed("Lore");
      assert.equal(await menu.isVisible(), true);
      assert.equal(await menu.getByRole("button", { name: "Change type", exact: true }).count(), 0, "nothing to confirm");

      await page.keyboard.press("Escape");
      await change("quest");
      await actions.click();
      // The page's own type, picked again to take a choice back, stays no choice once the page has another type.
      const own = menu.getByLabel("Change type", { exact: true });
      await own.selectOption("map");
      await own.selectOption("lore");
      await changed("Quests");
      assert.equal(await own.inputValue(), "quest");
      assert.equal(await menu.getByRole("button", { name: "Change type", exact: true }).count(), 0, "no step that nobody asked for");
    } finally {
      await context.close();
    }
  });

  for (const { when, name } of [
    { when: "under a sheet", name: "Sable Finch" },
    { when: "while a sheet that was asked for still loads", name: "Linnet Finch" },
  ]) {
    test(`a refusal that comes ${when} waits until the sheet closes, whose Escape it leaves alone`, async () => {
      const { context, page, menu, actions } = await openPage(LAPTOP, name);
      try {
        const loads = when.endsWith("loads");
        const copy = await refuses(page, "**/duplicate");
        await actions.click();
        await menu.getByRole("button", { name: "Duplicate", exact: true }).click();
        await copy.asked();
        // The sheet waits for the members, for 300 ms at most, which only pass here once the clock runs again.
        if (loads) {
          await page.route("**/members", () => undefined);
          await holdClock(page);
        }
        await page.getByRole("button", { name: /^Who sees this page/ }).click();
        const sheet = page.getByRole("dialog");
        if (loads) assert.equal(await sheet.isVisible(), false);
        else await sheet.waitFor();
        const refused = page.waitForResponse("**/duplicate");
        copy.answer();
        await refused;
        await sleep(300);
        assert.equal(await menu.count(), 0);
        if (loads) {
          await page.clock.runFor(1_000);
          await sheet.waitFor();
          assert.equal(await menu.count(), 0);
        }
        await page.keyboard.press("Escape");
        await sheet.waitFor({ state: "hidden" });
        await menu.getByRole("status").waitFor();
      } finally {
        await context.close();
      }
    });
  }

  test("a tap where Delete page comes up as a refusal opens the menu deletes nothing", async () => {
    const { context, page, menu, actions } = await openPage(PHONE, "Rook Finch");
    try {
      const copy = await refuses(page, "**/duplicate");
      const deleted: string[] = [];
      page.on("request", (r) => void (r.method() === "DELETE" && deleted.push(r.url())));
      await actions.tap();
      await menu.getByRole("button", { name: "Duplicate", exact: true }).tap();
      await copy.asked();
      await page.getByRole("textbox", { name: "Title" }).tap();
      await menu.waitFor({ state: "detached" });
      await holdClock(page);
      copy.answer();
      await menu.getByRole("status").waitFor();
      const remove = menu.getByRole("button", { name: "Delete page", exact: true });
      const box = (await remove.boundingBox())!;
      const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await tap();
      await sleep(300);
      assert.deepEqual(deleted, []);
      assert.equal(await remove.isVisible(), true, "the menu stays open");
      await pastDoubleTap(page);
      await tap();
      await waitFor("the page on its way to the trash", () => deleted.length === 1 || null);
    } finally {
      await context.close();
    }
  });
});
