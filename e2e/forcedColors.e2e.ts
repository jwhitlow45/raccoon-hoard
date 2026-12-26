import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, invitePanel, newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";

/**
 * Forced colors, as Windows has them in high contrast
 * (docs/design/ux-pass.md, section 6). The browser then drops every shadow
 * and every fill, so whatever only those say is gone unless
 * client/globals.css and client/body.css bring it back: the main button,
 * what is picked, what can't be tapped, the dot and the tick that say who
 * sees a page, and a done item of a list. Each is checked on the system's
 * dark ground and on its light one, and nothing may change its place.
 */

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
const SCHEMES = ["dark", "light"] as const;
let server: Server;
let browser: Browser;
let dm: TestAccount;
let bree: TestAccount;
let campaign: string;
let shared: PageAnswer;

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
  dm = await signedUpAccount(server, { displayName: "Wren" });
  bree = await signedUpAccount(server, { email: newAddress("bree"), displayName: "Bree" });
  const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
  campaign = (await newCampaign(server, dm, "Lanterns of Vel")).id;
  await addMember(campaign, bree.email, "player");
  await addMember(campaign, corin.email, "player");
  const { sessionId } = (await (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${dm.cookie}` } })).json()) as { sessionId: string };
  const ask = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${server.origin}/api/campaigns/${campaign}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: sessionId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.ok(res.ok, `${path} answered ${res.status}`);
    return (await res.json()) as T;
  };
  shared = (await ask<{ page: PageAnswer }>("/pages", { type: "lore", title: "The drowned bells" })).page;
  const item = (text: string, checked: boolean) => ({ type: "taskItem", attrs: { checked }, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  await ask(`/pages/${shared.id}/body`, { baseRev: shared.bodyRev, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "taskList", content: [item("Ring the first bell", true), item("Ring the second bell", false)] }] } });
  const { members } = await ask<{ members: Array<{ accountId: string; displayName: string }> }>("/members");
  await ask(`/pages/${shared.id}/audience`, { audience: "chosen", readers: members.filter((m) => m.displayName === "Bree").map((m) => m.accountId) });
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

async function open(path: string, account = dm): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await useSession(context, server, account);
  const page = await context.newPage();
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return { context, page };
}

type Look = { color: string; backgroundColor: string; borderTopColor: string; boxShadow: string; stroke: string; backgroundImage: string; content: string };
/** What an element is drawn with, or its `::before` or `::after`. */
function look(target: Locator, pseudo?: string): Promise<Look> {
  return target.evaluate((el, at) => {
    const { color, backgroundColor, borderTopColor, boxShadow, stroke, backgroundImage, content } = (globalThis as unknown as { getComputedStyle(el: unknown, pseudo?: string): Look }).getComputedStyle(el, at);
    return { color, backgroundColor, borderTopColor, boxShadow, stroke, backgroundImage, content };
  }, pseudo);
}

/** What a control is drawn with at rest, under a mouse and under a press, which ends beside it and so does nothing. */
async function underPointer(page: Page, target: Locator): Promise<Record<"rest" | "hover" | "pressed", Pick<Look, "color" | "backgroundColor" | "borderTopColor">>> {
  const drawn = async () => {
    const { color, backgroundColor, borderTopColor } = await look(target);
    return { color, backgroundColor, borderTopColor };
  };
  await page.mouse.move(0, 0);
  const rest = await drawn();
  await target.hover();
  const hover = await drawn();
  await page.mouse.down();
  const pressed = await drawn();
  await page.mouse.move(0, 0);
  await page.mouse.up();
  return { rest, hover, pressed };
}

/** Every control's place and size, by its words. */
function places(page: Page): Promise<string[]> {
  return page.locator("[data-kind], select, input").evaluateAll((all) =>
    all.map((el) => {
      const { x, y, width, height } = (el as unknown as { getBoundingClientRect(): { x: number; y: number; width: number; height: number } }).getBoundingClientRect();
      return `${(el as unknown as { textContent: string }).textContent}: ${[x, y, width, height].join(" ")}`;
    }),
  );
}

/** Runs `check` on both of the system's grounds, and that no control is elsewhere than without forced colors. */
async function forced(page: Page, name: string, check: () => Promise<void>): Promise<void> {
  await page.emulateMedia({ forcedColors: "none", colorScheme: "dark" });
  const before = await places(page);
  assert.ok(before.length > 0);
  for (const colorScheme of SCHEMES) {
    await page.emulateMedia({ forcedColors: "active", colorScheme });
    assert.deepEqual(await places(page), before, `${name}, ${colorScheme}: nothing changes its box`);
    await shots.take(page, `forced-${name}-${colorScheme}`, { fullPage: false });
    await check();
  }
}

describe("forced colors", () => {
  test("the main button is the solid one, the picked choice and the section shown have an edge, and a select's arrow stands out from its ground", async () => {
    const { context, page } = await open(`/c/${campaign}/members`);
    try {
      const panel = await invitePanel(page);
      const join = panel.getByRole("radiogroup", { name: "Join as" });
      // The members come in over the invites and push them down.
      await page.getByRole("region", { name: "Members", exact: true }).getByRole("button", { name: /^Role of / }).nth(2).waitFor();
      await forced(page, "members", async () => {
        const main = await look(page.getByRole("button", { name: "Make invite", exact: true }));
        const act = await look(page.getByRole("button", { name: "Invite people", exact: true }));
        assert.deepEqual([main.backgroundColor, main.color], [act.color, act.backgroundColor], "the main button is an act's colors the other way around");
        const { rest, hover, pressed } = await underPointer(page, page.getByRole("button", { name: "Make invite", exact: true }));
        assert.deepEqual({ hover, pressed }, { hover: rest, pressed: rest }, "a pointer leaves the main button's words on the system's fill");
        assert.notEqual((await look(join.getByRole("radio", { checked: true }))).boxShadow, "none");
        assert.equal((await look(join.getByRole("radio", { checked: false }).first())).boxShadow, "none");
        const index = page.getByRole("navigation", { name: "Campaign" });
        assert.notEqual((await look(index.getByRole("link", { name: "Members", exact: true }))).boxShadow, "none");
        assert.equal((await look(index.getByRole("link", { name: "Settings", exact: true }))).boxShadow, "none");
        for (const name of ["Members", "Quests"]) {
          const line = index.getByRole("link", { name: new RegExp(`^${name}`) });
          assert.equal((await look(line.locator("svg"))).stroke, (await look(line.locator("svg + span"))).color, `the icon of ${name} is in the color of its words`);
        }
      });
      const arrow = (await look(page.locator("select").first())).backgroundImage;
      assert.match(arrow, /%23000/, "a dark arrow on the light ground");
      await page.emulateMedia({ forcedColors: "active", colorScheme: "dark" });
      assert.notEqual((await look(page.locator("select").first())).backgroundImage, arrow, "and the page's own on the dark one");
    } finally {
      await context.close();
    }
  });

  test("a style that is on, a button that is off and a done item each differ from the rest, and an Add draws no edge over the words above it", async () => {
    const { context, page } = await open(`/c/${campaign}/pages/${shared.id}`);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await page.getByRole("textbox", { name: "Page text" }).locator("p").last().click();
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await page.getByRole("button", { name: "Bold", exact: true, pressed: true }).waitFor();
      await forced(page, "page", async () => {
        const bold = await look(page.getByRole("button", { name: "Bold", exact: true }));
        const italic = await look(page.getByRole("button", { name: "Italic", exact: true }));
        assert.notEqual(bold.boxShadow, "none");
        assert.equal(italic.boxShadow, "none");
        const redo = page.getByRole("button", { name: "Redo", exact: true });
        assert.equal(await redo.getAttribute("aria-disabled"), "true");
        assert.notEqual((await look(redo)).color, italic.color, "what can't be tapped is dim");
        const boxes = page.locator('ul[data-type="taskList"] li > label');
        assert.equal((await look(boxes.nth(0), "::before")).backgroundColor, italic.color, "a done item's check");
        assert.equal((await look(boxes.nth(1), "::before")).content, "none");
        assert.equal((await look(page.getByRole("button", { name: "Add a name", exact: true }))).borderTopColor, "rgba(0, 0, 0, 0)");
        const { rest, hover, pressed } = await underPointer(page, page.getByRole("button", { name: "Add text", exact: true }));
        assert.equal(rest.backgroundColor, "rgba(0, 0, 0, 0)");
        assert.deepEqual({ hover, pressed }, { hover: rest, pressed: rest }, "a pointer puts no fill and no edge behind an Add's words");
      });
    } finally {
      await context.close();
    }
  });

  test("a done item keeps its check in the system's color for somebody who only reads the list", async () => {
    const { context, page } = await open(`/c/${campaign}/pages/${shared.id}`, bree);
    try {
      // The page draws its body first and swaps it for the editor's own view once that code is in. A list read before
      // the swap can be taken off the page between two reads, and an element off the page has an empty computed style.
      const boxes = page.locator('[data-reads] .hoard-editor ul[data-type="taskList"] li > label');
      await boxes.nth(1).waitFor();
      await forced(page, "read", async () => {
        const words = await look(page.getByRole("heading", { level: 1 }));
        assert.equal((await look(boxes.nth(0), "::before")).backgroundColor, words.color);
        assert.equal((await look(boxes.nth(1), "::before")).content, "none");
      });
    } finally {
      await context.close();
    }
  });

  test("who sees a page reads without a color: the picked audience has its dot, each chosen player a tick, and each audience its words and sign", async () => {
    const { context, page } = await open(`/c/${campaign}/pages/${shared.id}`);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await page.getByRole("button", { name: "Shared with Bree" }).first().click();
      const picker = page.getByRole("dialog");
      await picker.getByRole("checkbox", { name: "Bree" }).waitFor();
      await forced(page, "picker", async () => {
        const words = (await look(picker.getByRole("button", { name: "Cancel", exact: true }))).color;
        const dot = picker.getByRole("radio", { checked: true }).locator("xpath=preceding-sibling::span/span");
        assert.equal((await look(dot)).backgroundColor, words, "the dot");
        const tick = picker.getByRole("checkbox", { name: "Bree" }).locator("xpath=preceding-sibling::span").locator("svg path");
        assert.equal((await look(tick)).stroke, words, "the tick");
        assert.equal(await picker.getByRole("checkbox", { name: "Corin" }).locator("xpath=preceding-sibling::span").locator("svg path").count(), 0);
        assert.equal((await look(picker.getByText("Chosen players", { exact: true }))).color, words, "the audience's words");
        const share = picker.getByRole("button", { name: "Share", exact: true });
        assert.equal(await share.getAttribute("aria-disabled"), "true");
        assert.notEqual((await look(share)).color, words, "a main button that is off is dim, not solid");
        assert.notEqual((await look(share)).backgroundColor, words, "nor is its fill the one a main button has");
      });
    } finally {
      await context.close();
    }
  });
});
