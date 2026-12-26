import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Locator, Page } from "playwright-core";
import sharp from "sharp";
import { runnerImport } from "vite";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchChrome, ROOT, startServer, type Server } from "./harness.ts";
import { offTheLine, paintedPage, PAINTED_ARGS, readPainted } from "./paint.ts";

/**
 * The words, the sign, the spinner and the check of one control stand on one
 * middle line (docs/design/ux-pass.md, section 6), read from the pixels the
 * browser paints. Every part a control is drawn from is read in every state
 * that can move them (client/components/controlSamples.tsx), at the sizes
 * people read at, and then every control of the app's screens, since a place
 * can give one letters or lines of its own.
 */

let served: HttpServer;
let origin: string;
let browser: Browser;
let server: Server;
let dm: TestAccount;
/** The path of each screen, by its name. */
let screens: Record<string, string>;
/** The page with a label on each of its parts, and the list of what was hidden again. */
let labeled: { page: string; knows: string };

/** Draws the page `zoom` times as large and reads each control inside `root`. */
async function offTheLineIn(page: Page, root: string, where: string, zoom: number, least: number): Promise<string[]> {
  await page.evaluate(async (by) => {
    const { document } = globalThis as unknown as { document: { documentElement: { style: { zoom: string } }; fonts: { ready: Promise<unknown> } } };
    document.documentElement.style.zoom = String(by);
    await document.fonts.ready;
  }, zoom);
  // A spinner waits 300 ms before it shows.
  await page.waitForTimeout(600);
  const painted = await readPainted(page, root);
  assert.ok(painted.filter((c) => c.words !== null).length >= least, `${where}: read the words of ${painted.length} controls`);
  return offTheLine(painted, `${where}, ${zoom * 100}%`);
}

/** Whether two pictures of one control differ by a stroke. A round corner drawn twice differs by a shade of its own. */
async function differ(...pictures: [Buffer, Buffer]): Promise<boolean> {
  const [a, b] = (await Promise.all(pictures.map((p) => sharp(p).removeAlpha().raw().toBuffer()))) as [Buffer, Buffer];
  return a.length !== b.length || a.some((value, i) => Math.abs(value - b[i]!) > 40);
}

before(async () => {
  // As client/components/componentTesting.ts loads one, whose types of React's this suite's TypeScript project has no use for.
  const { module } = await runnerImport<{ controlSamples(): string }>(path.join(ROOT, "client/components/controlSamples.tsx"), { configFile: false, root: ROOT, logLevel: "error" });
  const page = `<!doctype html><html lang="en"><head><link rel="stylesheet" href="/globals.css"></head><body><main style="display:flex;flex-wrap:wrap;gap:16px;padding:16px;align-items:flex-start">${module.controlSamples()}</main></body></html>`;
  const css = await readFile(path.join(ROOT, "client/globals.css"));
  served = createServer((req, res) => {
    const asked = req.url ?? "/";
    if (/^\/fonts\/[\w-]+\.woff2$/.test(asked)) return void readFile(path.join(ROOT, "public", asked)).then((font) => res.writeHead(200, { "content-type": "font/woff2" }).end(font));
    res.writeHead(200, { "content-type": asked === "/globals.css" ? "text/css" : "text/html; charset=utf-8" }).end(asked === "/globals.css" ? css : page);
  });
  await new Promise<void>((resolve) => served.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(served.address() as AddressInfo).port}`;
  browser = await launchChrome({ args: PAINTED_ARGS });
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  dm = await signedUpAccount(server, { displayName: "Wren" });
  const bree = await signedUpAccount(server, { email: newAddress("bree"), displayName: "Bree" });
  await newCampaign(server, dm, longCampaignName());
  const campaign = (await newCampaign(server, dm, "Lanterns of Vel")).id;
  await addMember(campaign, bree.email, "player");
  const { sessionId } = (await (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${dm.cookie}` } })).json()) as { sessionId: string };
  const ask = async <T>(method: string, at: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${server.origin}/api/campaigns/${campaign}${at}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: sessionId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.ok(res.ok, `${method} ${at} answered ${res.status}`);
    // A page moved to the trash is answered without a body.
    return (res.status === 204 ? undefined : await res.json()) as T;
  };
  const made = async (type: string, title: string) => (await ask<{ page: PageAnswer }>("POST", "/pages", { type, title })).page;
  const marrow = await made("person", "Marrow, who keeps the ferry");
  await ask("POST", `/pages/${marrow.id}/properties`, { fields: { status: "dead" } });
  await ask("DELETE", `/pages/${(await made("lore", "The drowned bells")).id}`);
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const sabine = await made("person", "Sabine Korr");
  const secret = { type: "secret", attrs: { id: randomUUID() }, content: [paragraph("She lets the smugglers through at the new moon.")] };
  // Two paragraphs of two lines on a phone, so the secret's label stands under the title and a number of lines.
  const keeper = "The keeper of every crossing between Brindlewick and the east bank, who knows each barge by its lamp.";
  await ask("POST", `/pages/${sabine.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [paragraph(keeper), paragraph(keeper), secret, paragraph(keeper)] } });
  await ask("POST", `/pages/${sabine.id}/properties`, { fields: { status: "alive" } });
  await ask("POST", `/pages/${sabine.id}/properties`, { alias: "The Ferrywarden", trueValues: { status: "dead" } });
  await ask("POST", `/pages/${sabine.id}/audience`, { audience: "party" });
  const ledger = await made("lore", "The harbor's second ledger");
  await ask("POST", `/pages/${ledger.id}/audience`, { audience: "party" });
  await ask("POST", `/pages/${ledger.id}/audience`, { audience: "dms" });
  labeled = { page: `/c/${campaign}/pages/${sabine.id}`, knows: `/c/${campaign}/who-knows-what` };
  screens = {
    "Your campaigns": "/campaigns",
    Account: "/account",
    Members: `/c/${campaign}/members`,
    Settings: `/c/${campaign}/settings`,
    "a list": `/c/${campaign}/people`,
    "a page": `/c/${campaign}/pages/${marrow.id}`,
    "Who knows what": labeled.knows,
    "New page": `/c/${campaign}/pages/new`,
    Trash: `/c/${campaign}/trash`,
  };
});

after(async () => {
  await browser?.close();
  await server?.stop();
  await new Promise((resolve) => (served ? served.close(resolve) : resolve(undefined)));
});

describe("the middle line of a control", () => {
  for (const zoom of [1, 1.3, 2]) {
    test(`words and signs stand on it in every kind and state at ${zoom * 100}%`, async () => {
      const page = await browser.newPage({ viewport: null });
      try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await paintedPage(page, { width: 1280, height: 900 });
        await page.goto(origin);
        assert.deepEqual(await offTheLineIn(page, "main", "the parts", zoom, 30), []);
      } finally {
        await page.close();
      }
    });

    test(`words that a narrow place cuts at their end keep their accents and tails whole at ${zoom * 100}%`, async () => {
      const page = await browser.newPage({ viewport: null });
      try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await paintedPage(page, { width: 1280, height: 900 });
        await page.goto(origin);
        const cut = await page.evaluate(async (by) => {
          type El = { textContent: string; dataset: Record<string, string>; checkVisibility(): boolean };
          const { document, getComputedStyle } = globalThis as unknown as { document: { documentElement: { style: { zoom: string } }; fonts: { ready: Promise<unknown> }; querySelectorAll(s: string): Iterable<El> }; getComputedStyle(el: El): { overflowY: string } };
          document.documentElement.style.zoom = String(by);
          await document.fonts.ready;
          const all = [...document.querySelectorAll("[data-words]")].filter((el) => el.checkVisibility() && getComputedStyle(el).overflowY === "hidden");
          all.forEach((el, i) => {
            el.dataset.cut = String(i);
            // An H at the end, whose sides are straight: a y leans over its own room by part of a pixel, which the end of the words may cut.
            el.textContent = "\u00c5\u00c9jgyH";
          });
          return all.length;
        }, zoom);
        assert.ok(cut >= 5, `found ${cut} that cut`);
        const wrong: string[] = [];
        for (let i = 0; i < cut; i++) {
          const words = page.locator(`[data-cut="${i}"]`);
          const control = words.locator("xpath=..");
          const was = await control.screenshot();
          await words.evaluate((el) => {
            (el as unknown as { style: { overflow: string } }).style.overflow = "visible";
          });
          if (await differ(was, await control.screenshot())) wrong.push(await control.evaluate((el) => (el as unknown as { outerHTML: string }).outerHTML.slice(0, 300)));
        }
        assert.deepEqual(wrong, []);
      } finally {
        await page.close();
      }
    });
  }

  test("an arrow level with the first of a row's lines is off it, since it says what the whole row does", async () => {
    const page = await browser.newPage({ viewport: null });
    try {
      await paintedPage(page, { width: 1280, height: 900 });
      await page.goto(origin);
      const rows = page.locator('main :is(a, button):has(> [data-arrow])').filter({ hasText: "One line under it" });
      assert.equal(await rows.count(), 2, "one that goes and one that opens");
      for (const row of await rows.all()) {
        await row.evaluate((el) => {
          type El = { style: { position: string; top: string }; getBoundingClientRect(): { y: number; height: number }; querySelector(selector: string): El };
          const [words, arrow] = ["[data-words]", ":scope > [data-arrow]"].map((part) => (el as unknown as El).querySelector(part)) as [El, El];
          const middle = (part: El) => part.getBoundingClientRect().y + part.getBoundingClientRect().height / 2;
          Object.assign(arrow.style, { position: "relative", top: `${middle(words) - middle(arrow)}px` });
        });
      }
      const wrong = await offTheLineIn(page, "main", "the parts", 1, 30);
      assert.deepEqual(wrong.map((line) => /: (\w+) ".*": its (\w+) stands .* px off the middle of its (\w+)$/.exec(line)?.slice(1)), [["goRow", "arrow", "row"], ["openLine", "arrow", "row"]], wrong.join("\n"));
    } finally {
      await page.close();
    }
  });

  for (const width of [1440, 390]) {
    test(`and so they do on the app's screens, ${width} px wide`, async () => {
      const context = await browser.newContext({ viewport: null });
      const wrong: string[] = [];
      try {
        await useSession(context, server, dm);
        for (const [name, path] of Object.entries(screens)) {
          // Not on a phone, whose layout goes by the width a larger page would no longer have.
          for (const zoom of width === 1440 ? [1, 2] : [1]) {
            const page = await context.newPage();
            // At 200% a window holds half as much, so it is drawn twice as wide.
            await paintedPage(page, { width: width * zoom, height: 900 });
            await page.goto(server.origin + path);
            await page.locator("main").first().waitFor();
            await page.waitForLoadState("networkidle");
            wrong.push(...(await offTheLineIn(page, "body", `${name}, ${width} px`, zoom, 1)));
            await page.close();
          }
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(wrong, []);
    });

    // Above, each control is moved onto a whole pixel first. These stand under a title, text and small lines, whose heights
    // bring them there (client/lib/theme.ts, `wholeLine()`), so nothing is moved.
    test(`a page's labels, a member's row and Share again stand on it where the page has them, ${width} px wide`, async () => {
      const context = await browser.newContext({ viewport: null });
      const read = async (path: string, ready: (page: Page) => Promise<unknown>, which: RegExp, also: string | null = null) => {
        const page = await context.newPage();
        await paintedPage(page, { width, height: 900 });
        await page.goto(server.origin + path);
        await ready(page);
        await page.waitForLoadState("networkidle");
        await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready.then(() => null));
        const painted = (await readPainted(page, "main", { also, inPlace: true })).filter((c) => which.test(c.name));
        await page.close();
        return painted.map(({ name, top, each, signs }) => {
          const middles = [...each, ...signs.map((sign) => sign.middle)];
          return { name, top, parts: middles.length, off: Math.max(...middles) - Math.min(...middles) };
        });
      };
      try {
        await useSession(context, server, dm);
        const open = async (page: Page, line: Locator) => {
          await line.waitFor();
          if ((await line.getAttribute("aria-expanded")) !== "true") await line.click();
        };
        const labels = await read(
          labeled.page,
          async (page) => {
            await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
            await page.getByRole("button", { name: /^For players: / }).click();
            if (width < 1024) await open(page, page.getByRole("button", { name: /^Details/ }));
            await page.getByRole("button", { name: "Who sees Status: Only you", exact: true }).waitFor();
          },
          /^Who sees /,
        );
        assert.deepEqual(labels.map((l) => l.name).sort(), ["Who sees Status: Only you", "Who sees the real name: Only you", "Who sees this page: The party sees this page", "Who sees this secret: Only you"]);
        const rows = await read(screens.Members!, (page) => page.getByRole("button", { name: /: Player$/ }).waitFor(), /^(Bree|Wren) /, 'li > div:has([data-arrow])');
        assert.equal(rows.length, 2, JSON.stringify(rows));
        const again = await read(labeled.knows, (page) => page.getByRole("button", { name: /^Share again/ }).waitFor(), /^Share again/);
        assert.equal(again.length, 1);
        // Each has words and at least one sign, and a member's row a name and a role as well.
        for (const { name, top, parts, off } of [...labels, ...rows, ...again]) {
          assert.ok(parts >= (rows.some((r) => r.name === name) ? 3 : 2), `${name}: read ${parts} parts`);
          assert.ok(off <= 0.5, `${name}: its words and signs stand ${off.toFixed(2)} px off each other`);
          // What a fraction does to them depends on the fraction, so they may be level by luck. The browser measures in 64ths of a px.
          assert.ok(Math.abs(top - Math.round(top)) <= 0.1, `${name}: its top stands at ${top} px`);
        }
      } finally {
        await context.close();
      }
    });
  }
});
