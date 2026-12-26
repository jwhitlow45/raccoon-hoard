import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { color } from "../client/lib/theme.ts";
import { clearLoopbackLimits, newAddress, PASSWORD, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, hurried, launchChrome, openLine, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Unsaved edits kept on the device (docs/design/m3-pages.md, section 5.6,
 * and section 12's Device copies row and the offline edit of Flows end to
 * end, as far as a browser shows them): an edit made offline reads
 * "Offline, saved on this device", survives the tab closing and sends when
 * the app starts again online. A save whose answer was lost goes again
 * first and unchanged after a reload. **Sign out** asks first and deletes
 * the copies, a session that ended elsewhere keeps them for the same
 * person's next sign-in, and another account's sign-in deletes them. A
 * page that is gone takes its copy. A Player made a Viewer keeps the copy
 * with **Copy my text** and **Discard my changes**. A background send that
 * meets a conflict leaves "1 page not saved" in the header. A device that
 * refuses writes says so. A field value the page's type lost on another
 * device is kept apart with **Copy my text** and **Discard**. Commit 4's
 * review round 1 adds the fixes' own: the copy follows a body loaded on
 * the same hold, a background send tries again and answers **Edit here**,
 * a sign-in whose binding fails takes nothing of the account before, a
 * removed campaign takes its copies from `/`, properties the device cannot
 * keep say so, text typed and never submitted outlives the tab, and the
 * sign-out after a password change's late answer says what it deleted.
 * Round 2 adds a late Leave or Delete answer across a switch of account,
 * text typed and never submitted that the device cannot keep, and copies
 * that wait on the person loading no sending code.
 */

const PHONE = { width: 390, height: 844, phone: true } as const;
const LAPTOP = { width: 1280, height: 800, phone: false } as const;
type Size = { width: number; height: number; phone: boolean };
/** The theme's red words, as a browser says it. */
const RED = `rgb(${[1, 3, 5].map((at) => parseInt(color.dangerText.slice(at, at + 2), 16)).join(", ")})`;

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

async function newContext(size: Size, account: TestAccount | null, init?: string): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, permissions: ["clipboard-read", "clipboard-write"] });
  if (account) await useSession(context, server, account);
  if (init) await context.addInitScript(init);
  return context;
}

async function openPage(context: BrowserContext, path: string): Promise<Page> {
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return page;
}

/**
 * Keeps the campaign's live connection out of a page whose clock a test runs
 * on by itself. Minutes that pass in an instant are longer than a socket may
 * take to open, so the page gives up on one that is still opening, and
 * Chrome logs that as a warning.
 */
async function withoutLive(page: Page): Promise<void> {
  await page.routeWebSocket(/\/api\/campaigns\/[^/]+\/live$/, () => undefined);
}

async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ type, title }),
  });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

function editorOf(page: Page) {
  return page.getByRole("textbox", { name: "Page text" });
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

async function storedText(pageId: string): Promise<{ text: string; rev: number }> {
  const { rows } = await db.query<{ body: unknown; body_rev: number }>("select body, body_rev from pages where id = $1", [pageId]);
  return { text: JSON.stringify(rows[0]?.body ?? null), rev: rows[0]?.body_rev ?? -1 };
}

/** A field's stored value, or undefined while the page has none. */
async function storedField(pageId: string, key: string): Promise<unknown> {
  const { rows } = await db.query<{ value: unknown }>("select value from page_fields where page_id = $1 and key = $2", [pageId, key]);
  return rows[0]?.value;
}

/**
 * What this device keeps for its sign-in: whether it has an epoch, its
 * copies that hold unsaved edits, and every copy record, a tab's claim on
 * a page with nothing unsaved among them.
 */
async function kept(page: Page): Promise<{ epoch: boolean; copies: string[]; records: number }> {
  return page.evaluate(() => {
    const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "");
    const records = keys.filter((k) => k.startsWith("hoard.draft.")).map((k) => storage.getItem(k) ?? "");
    return { epoch: keys.includes("hoard.epoch"), copies: records.filter((r) => !r.includes('"edits":null')), records: records.length };
  });
}

/** The words of what holds the keyboard's focus. */
async function focusedText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent?.trim());
}

/** A copy that holds `text`, as this device keeps it. */
async function copyHolds(page: Page, text: string): Promise<boolean> {
  return (await kept(page)).copies.some((c) => c.includes(text));
}

/** Saves that fail for now, so what was typed stays on the device. */
async function savesFail(page: Page): Promise<void> {
  await page.route("**/body", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await shots.take(page, `m3d-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** A copy of `pageId` written under this device's adopted epoch, as a tab of that account would have left it. */
async function seedCopy(page: Page, pageId: string, campaignId: string, edits: Record<string, unknown>): Promise<void> {
  const record = { campaign: campaignId, title: "Seeded", at: Date.now(), ackRev: 0, pending: null, body: null, newLinks: {}, props: null, kept: [], lines: [], stuck: null, ...edits };
  await page.evaluate(
    ([pageId, record]) => {
      const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
      const epoch = JSON.parse(storage.getItem("hoard.epoch") ?? "null") as { account: string } | null;
      if (epoch === null) throw new Error("this device has no epoch");
      storage.setItem(`hoard.draft.${epoch.account}.${pageId}`, JSON.stringify({ v: 1, holder: "seeded", edits: record }));
    },
    [pageId, record] as const,
  );
}

/** The epoch adopted, so copies may be kept. */
async function adopted(page: Page): Promise<void> {
  await waitFor("the epoch", async () => (await kept(page)).epoch || null);
}

/** The tab shown again, which makes the open page read itself again. */
async function shownAgain(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
}

/** Moves within the app, as a link does, so what the tab holds in memory stays. */
async function goWithin(page: Page, to: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, to);
}

/** A field's control in the properties panel, opened with its Add button while it has no value. */
async function addField(page: Page, label: string): Promise<void> {
  const panel = await detailsOf(page);
  await panel.getByRole("button", { name: `Add ${label}`, exact: true }).click();
}

async function signInHere(page: Page, account: TestAccount): Promise<void> {
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname !== "/signin");
}

describe("unsaved edits kept on the device", () => {
  // The file signs up more accounts than one address may in an hour.
  beforeEach(clearLoopbackLimits);

  test("an edit made offline reads Offline, saved on this device, outlives the tab, and goes when the app starts again online", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Offline");
    const context = await newContext(PHONE, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await editorOf(page).tap();
      await context.setOffline(true);
      await page.keyboard.type("Written offline.");
      await waitFor("the offline status", async () => (await status(page)) === "Offline, saved on this device");
      await waitFor("the copy", () => copyHolds(page, "Written offline."));
      await layoutOk(page, PHONE, "offline-saved-on-device");
      await page.close();
      assert.equal((await storedText(made.id)).text.includes("Written offline."), false);
      // The app starts again online, on another screen, and sends the copy.
      await context.setOffline(false);
      const home = await openPage(context, `/c/${campaign.id}`);
      await waitFor("the copy sent", async () => (await storedText(made.id)).text.includes("Written offline.") || null);
      await waitFor("the copy deleted", async () => (await kept(home)).copies.length === 0 || null);
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, LAPTOP])
    test(`offline, a page with unsaved changes that is opened again says they are saved on this device, and it opens by itself once the connection is back, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "The Tide");
      const context = await newContext(size, dm);
      try {
        const page = await openPage(context, `/c/${campaign.id}/lore`);
        const lost = page.getByText("Can't reach the server. Check your connection and try again.", { exact: true });
        const keptHere = page.getByText("Your changes to this page are saved on this device.", { exact: true });
        await page.getByRole("link", { name: "The Tide" }).click();
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await editorOf(page).click();
        await context.setOffline(true);
        await page.keyboard.type("It takes the lamps first.");
        await waitFor("the copy", () => copyHolds(page, "It takes the lamps first."));

        // The list it came from has no copy to speak of, and the page has.
        await page.goBack();
        await lost.waitFor();
        assert.equal(await keptHere.count(), 0);
        await page.goForward();
        await keptHere.waitFor();
        await lost.waitFor();
        await layoutOk(page, size, "offline-page-kept");

        await context.setOffline(false);
        await editorOf(page).getByText("It takes the lamps first.").waitFor();
        await waitFor("the words stored", async () => (await storedText(made.id)).text.includes("It takes the lamps first.") || null);
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
        assert.equal(await page.getByText(/^This page changed somewhere else/).count(), 0);

        // A list does the same.
        await context.setOffline(true);
        await page.goBack();
        await lost.waitFor();
        await context.setOffline(false);
        await page.getByRole("link", { name: "The Tide" }).waitFor();
      } finally {
        await context.close();
      }
    });

  test("while the server can't be reached, a page, a list, Your campaigns and the app as it starts are read again by themselves after 5, 15 and 45 seconds and then each minute, and keep their words and the focus meanwhile, and a press as it all comes up does nothing (WORDS-OPUS-4 and 9)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "The Tide");
    const api = `/api/campaigns/${campaign.id}/pages`;
    const context = await newContext(LAPTOP, dm);
    try {
      for (const { path, read, shows } of [
        { path: `/c/${campaign.id}/pages/${made.id}`, read: `${api}/${made.id}`, shows: (page: Page) => page.getByRole("textbox", { name: "Title" }) },
        { path: `/c/${campaign.id}/lore`, read: api, shows: (page: Page) => page.getByRole("link", { name: "The Tide" }) },
        { path: "/campaigns", read: "/api/campaigns", shows: (page: Page) => page.getByRole("link", { name: /Lanterns of Vel/ }) },
        { path: "/campaigns", read: "/api/config", shows: (page: Page) => page.getByRole("link", { name: /Lanterns of Vel/ }) },
      ]) {
        const page = await openPage(context, "/account");
        let reads = 0;
        let away = true;
        await page.route((url) => url.pathname === read, (route) => {
          reads++;
          return away ? route.abort() : route.continue();
        });
        await withoutLive(page);
        await page.clock.install();
        await page.goto(server.origin + path);
        const again = page.getByRole("button", { name: "Try again", exact: true });
        await again.waitFor();
        await page.clock.pauseAt(new Date(Date.now() + 1_000));
        await again.focus();
        const first = reads;
        for (const [i, seconds] of [5, 15, 45, 60, 60].entries()) {
          // A second or so has gone by since the first failure, when the clock was stopped.
          await page.clock.runFor(1_000 * (seconds - (i === 0 ? 3 : 1)));
          await sleep(200);
          assert.equal(reads, first + i, `${read}: not yet after ${seconds} s`);
          await page.clock.runFor(i === 0 ? 3_000 : 1_000);
          await waitFor(`${read} read after ${seconds} s`, async () => reads === first + i + 1 || null);
          // Its failure sets the next wait.
          await sleep(200);
          assert.equal(await again.evaluate((el) => (el as unknown as { ownerDocument: { activeElement: unknown } }).ownerDocument.activeElement === el), true, "the button stays, and keeps the focus");
        }
        away = false;
        await page.clock.runFor(60_000);
        const shown = shows(page).first();
        await shown.waitFor();
        assert.equal(await again.count(), 0);
        await hurried(page);
        const where = () => page.evaluate(() => {
          const { location, document } = globalThis as unknown as { location: { pathname: string }; document: { activeElement: { tagName: string } | null } };
          return [location.pathname, document.activeElement?.tagName];
        });
        const was = await where();
        await shown.click();
        await sleep(200);
        assert.deepEqual(await where(), was, `${read}: a finger on its way to something else`);
        await pastDoubleTap(page);
        await shown.click();
        await waitFor(`${read}: a press that counts`, async () => String(await where()) !== String(was) || null);
        await page.close();
      }
    } finally {
      await context.close();
    }
  });

  test("a campaign, a page, a list, the trash and the invites that couldn't be read are read once when the tab is shown again, and where the server named a time not before it (WORDS-07)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "The Tide");
    const at = `/c/${campaign.id}`;
    const api = `/api/campaigns/${campaign.id}`;
    const context = await newContext(LAPTOP, dm);
    try {
      for (const { path, read } of [
        { path: at, read: api },
        { path: `${at}/pages/${made.id}`, read: `${api}/pages/${made.id}` },
        { path: `${at}/lore`, read: `${api}/pages` },
        { path: `${at}/trash`, read: `${api}/trash` },
        { path: `${at}/members`, read: `${api}/invites` },
      ]) {
        const page = await openPage(context, "/account");
        let reads = 0;
        let named = false;
        await page.route((url) => url.pathname === read, (route) => {
          reads++;
          return named ? route.fulfill({ status: 503, contentType: "application/json", headers: { "Retry-After": "30" }, body: '{"error":"busy"}' }) : route.abort();
        });
        await withoutLive(page);
        await page.clock.install();
        await page.goto(server.origin + path);
        await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
        await page.clock.pauseAt(new Date(Date.now() + 1_000));
        await sleep(200);
        let before = reads;
        named = true;
        await shownAgain(page);
        await page.getByText("The server is busy. Try again in a moment.", { exact: true }).waitFor();
        await sleep(200);
        assert.equal(reads, before + 1, `${read}: one return to the tab makes one read`);
        before = reads;
        await page.clock.runFor(20_000);
        await shownAgain(page);
        await sleep(200);
        assert.equal(reads, before, `${read}: 30 seconds aren't over`);
        await page.clock.runFor(11_000);
        await waitFor(`${read} read once they are`, async () => reads === before + 1 || null);
        await page.close();
      }
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, LAPTOP])
    test(`further down a page the formatting bar says what isn't saved, moves none of the text for it, and says nothing beside the page's own status, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "character", "The Tide");
      const lines = Array.from({ length: 60 }, (_, i) => ({ type: "paragraph", content: [{ type: "text", text: `Line ${i + 1}.` }] }));
      await db.query("update pages set body = $2 where id = $1", [made.id, JSON.stringify({ type: "doc", content: lines })]);
      const context = await newContext(size, dm);
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        const barSays = page.getByRole("toolbar", { name: "Formatting" }).locator("[data-bar-status]");
        const last = editorOf(page).getByText(/^Line 60\./);
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await last.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" Low");
        await waitFor("the first words stored", async () => (await storedText(made.id)).text.includes(" Low") || null);
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
        assert.equal(await barSays.count(), 0);

        const before = (await last.boundingBox())!;
        await context.setOffline(true);
        await page.keyboard.type(" tide");
        await barSays.getByText("Offline, saved on this device", { exact: true }).waitFor();
        const box = (await barSays.boundingBox())!;
        assert.ok(box.y >= 0 && box.y + box.height <= size.height && box.x >= 0 && box.x + box.width <= size.width, `in the window: ${JSON.stringify(box)}`);
        assert.equal((await last.boundingBox())!.y, before.y, "the text stays");
        // A row of the bar's own and not a few words over a line's end, which would read as the line's.
        const whole = (await page.getByRole("toolbar", { name: "Formatting" }).boundingBox())!;
        assert.deepEqual([box.x, box.width], [whole.x, whole.width]);
        await layoutOk(page, size, "bar-offline");

        // At the page's top its own status says it, and the bar no longer does.
        await page.evaluate(() => (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0));
        await waitFor("the bar's words gone", async () => (await barSays.count()) === 0 || null);
        assert.equal(await status(page), "Offline, saved on this device");
        await last.scrollIntoViewIfNeeded();
        await barSays.waitFor();

        await context.setOffline(false);
        await waitFor("the rest stored", async () => (await storedText(made.id)).text.includes(" Low tide") || null);
        await waitFor("the bar's words gone once saved", async () => (await barSays.count()) === 0 || null);

        // A field's text that waits, here since another device's Change type took the field away, is said there too.
        const changed = await fetch(`${server.origin}/api/campaigns/${campaign.id}/pages/${made.id}/type`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(dm) },
          body: JSON.stringify({ type: "lore" }),
        });
        assert.equal(changed.status, 200);
        const panel = await detailsOf(page);
        await panel.getByRole("button", { name: "Add Class and level", exact: true }).click();
        await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
        await page.keyboard.press("Enter");
        await page.getByText("Class and level isn't part of a Lore page any more", { exact: false }).waitFor();
        await last.click();
        await barSays.getByText("Not saved yet. What waits is at the top of the page.", { exact: true }).waitFor();
      } finally {
        await context.close();
      }
    });

  for (const size of [PHONE, LAPTOP])
    test(`a page whose server can't be reached says so from the second failed try on, though the browser is online, for a field as for the text, at ${size.width} px (D-261225-25)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "character", "Corin Ash");
      const lines = Array.from({ length: 60 }, (_, i) => ({ type: "paragraph", content: [{ type: "text", text: `Line ${i + 1}.` }] }));
      await db.query("update pages set body = $2 where id = $1", [made.id, JSON.stringify({ type: "doc", content: lines })]);
      const context = await newContext(size, dm);
      const words = "Can't reach the server, saved on this device";
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await adopted(page);
        /** Loses every request of one kind until the words show, and counts them. */
        const lost = async (path: string, change: () => Promise<unknown>) => {
          let tries = 0;
          await page.route(`**/${path}`, (route) => {
            tries++;
            return route.abort("connectionrefused");
          });
          await change();
          await waitFor("the first try lost", async () => tries > 0 || null);
          await sleep(500);
          assert.deepEqual([tries, await status(page)], [1, "Saving…"], "most often it is over in a moment");
          await waitFor("the words", async () => (await status(page)) === words || null);
          assert.equal(tries, 2);
          await sleep(500);
          await page.unrouteAll({ behavior: "wait" });
        };

        await addField(page, "Class and level");
        const field = page.getByLabel("Class and level", { exact: true });
        await lost("properties", async () => {
          await field.fill("Fighter 3");
          await field.press("Enter");
        });
        await layoutOk(page, size, "unreached");
        await waitFor("the field stored", async () => (await storedField(made.id, "class")) === "Fighter 3" || null);
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);

        const last = editorOf(page).getByText(/^Line 60\./);
        const barSays = page.getByRole("toolbar", { name: "Formatting" }).locator("[data-bar-status]");
        await last.click();
        const before = (await last.boundingBox())!;
        await lost("body", () => page.keyboard.type("Low tide. "));
        await barSays.getByText(words, { exact: true }).waitFor();
        assert.ok(Math.abs((await last.boundingBox())!.y - before.y) < 1, "the text stays");
        await layoutOk(page, size, "bar-unreached");
        await waitFor("the text stored", async () => (await storedText(made.id)).text.includes("Low tide.") || null);
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
        assert.equal(await barSays.count(), 0);
      } finally {
        await context.close();
      }
    });

  test("tries that failed with no connection don't say that the server can't be reached once the connection is back (D-261225-25)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "The Tide");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await editorOf(page).click();
      await page.keyboard.type("Low tide.");
      await waitFor("the first words stored", async () => (await storedText(made.id)).text.includes("Low tide.") || null);
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);

      let failed = 0;
      page.on("requestfailed", (request) => void (request.url().endsWith("/body") && failed++));
      await context.setOffline(true);
      await page.keyboard.type(" High");
      await waitFor("the words", async () => (await status(page)) === "Offline, saved on this device" || null);
      await waitFor("two tries failed", async () => failed > 1 || null);
      assert.equal(await status(page), "Offline, saved on this device");

      const held: Route[] = [];
      await page.route("**/body", (route) => void held.push(route));
      await context.setOffline(false);
      await waitFor("the save out again", async () => held.length > 0 || null);
      assert.equal(await status(page), "Saving…");
      await held[0]!.continue();
      await page.unroute("**/body");
      await waitFor("the rest stored", async () => (await storedText(made.id)).text.includes("Low tide. High") || null);
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
    } finally {
      await context.close();
    }
  });

  test("a save the server stored, whose answer was lost before a reload, goes again first and unchanged, and the edits since build on it", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Lost answer");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      let held: { saveId: string; abort: () => Promise<void> } | null = null;
      await page.route("**/body", async (route) => {
        // The server stores it, and its answer never reaches the tab.
        await route.fetch();
        held = { saveId: (route.request().postDataJSON() as { saveId: string }).saveId, abort: () => route.abort() };
      });
      await editorOf(page).click();
      await page.keyboard.type("Stored, answer lost.");
      const first = await waitFor("the held save", () => held);
      await waitFor("stored", async () => (await storedText(made.id)).rev === 1 || null);
      await page.keyboard.type(" Typed after.");
      await waitFor("the copy", () => copyHolds(page, "Typed after."));
      await first.abort();
      await page.unrouteAll({ behavior: "ignoreErrors" });
      const sent: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().endsWith("/body")) sent.push((req.postDataJSON() as { saveId: string }).saveId);
      });
      await page.reload();
      await waitFor("both stored", async () => (await storedText(made.id)).text.includes("Typed after.") || null);
      assert.equal(sent[0], first.saveId, "the pending save goes first, unchanged");
      assert.equal((await storedText(made.id)).rev, 2, "no conflict and no save twice");
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
      assert.deepEqual((await kept(page)).copies, []);
    } finally {
      await context.close();
    }
  });

  test("Sign out asks first while copies exist, Stay keeps them, and Sign out anyway deletes them and the epoch before the server hears", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "person", "Mira Vell");
    const context = await newContext(PHONE, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).tap();
      await page.keyboard.type("Not yet saved.");
      await waitFor("the copy", () => copyHolds(page, "Not yet saved."));
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.getByText("Changes to Mira Vell aren't saved yet. Signing out deletes them from this device.").waitFor();
      await layoutOk(page, PHONE, "sign-out-step");
      await page.getByRole("button", { name: "Stay" }).tap();
      await page.getByRole("button", { name: "Sign out" }).waitFor();
      assert.ok(await copyHolds(page, "Not yet saved."));
      const signOuts: string[] = [];
      page.on("request", (req) => {
        if (req.url().endsWith("/api/session") && req.method() === "DELETE") signOuts.push("sent");
      });
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.getByRole("button", { name: "Sign out anyway" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      assert.deepEqual(signOuts, ["sent"]);
      assert.deepEqual(await kept(page), { epoch: false, copies: [], records: 0 });
    } finally {
      await context.close();
    }
  });

  test("a sign-up page's Sign out, for a device already signed in, asks first while copies exist, as the menu's does", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "person", "Mira Vell");
    const context = await newContext(PHONE, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).tap();
      await page.keyboard.type("Not yet saved.");
      await waitFor("the copy", () => copyHolds(page, "Not yet saved."));
      await page.goto(`${server.origin}/signup`);
      await page.getByText("You're signed in as Bree", { exact: false }).waitFor();
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.getByText("Changes to Mira Vell aren't saved yet. Signing out deletes them from this device.").waitFor();
      await layoutOk(page, PHONE, "sign-up-sign-out-step");
      await page.getByRole("button", { name: "Stay" }).tap();
      await page.getByText("You're signed in as Bree", { exact: false }).waitFor();
      assert.ok(await copyHolds(page, "Not yet saved."));
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.getByRole("button", { name: "Sign out anyway" }).tap();
      await waitFor("signed out", async () => (await page.getByText("You're signed in as Bree", { exact: false }).count()) === 0 || null);
      assert.deepEqual(await kept(page), { epoch: false, copies: [], records: 0 });
    } finally {
      await context.close();
    }
  });

  test("a session that ended elsewhere keeps the copies, which go once the same person signs in again, and another account's sign-in deletes them", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Ended elsewhere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.type("Kept for Bree.");
      await waitFor("the copy", () => copyHolds(page, "Kept for Bree."));
      // Signed out on another device: the next save meets 401 and this one shows Sign in, keeping the copy.
      await db.query("delete from auth_sessions where user_id = (select id from users where email = $1)", [dm.email]);
      await page.unrouteAll({ behavior: "wait" });
      await page.waitForURL((url) => url.pathname === "/signin", { timeout: 20_000 });
      assert.ok(await copyHolds(page, "Kept for Bree."), "a 401 keeps the copy");
      await signInHere(page, dm);
      await waitFor("the copy sent", async () => (await storedText(made.id)).text.includes("Kept for Bree.") || null);
      await waitFor("the copy deleted", async () => (await kept(page)).copies.length === 0 || null);
      // Again, and this time another account signs in on this device.
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" Never Corin's.");
      await waitFor("the copy", () => copyHolds(page, "Never Corin's."));
      await db.query("delete from auth_sessions where user_id = (select id from users where email = $1)", [dm.email]);
      await page.unrouteAll({ behavior: "wait" });
      await page.waitForURL((url) => url.pathname === "/signin", { timeout: 20_000 });
      await signInHere(page, other);
      await waitFor("Bree's copy deleted", async () => (await kept(page)).copies.length === 0 || null);
      assert.equal((await storedText(made.id)).text.includes("Never Corin's."), false);
    } finally {
      await context.close();
    }
  });

  test("a page that answers 404 takes its copy, and says the unsaved changes were deleted from this device", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Gone");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.type("About to go.");
      await waitFor("the copy", () => copyHolds(page, "About to go."));
      await db.query("delete from pages where id = $1", [made.id]);
      await page.unrouteAll({ behavior: "wait" });
      const words = "This page isn't available to you any more, so your unsaved changes were deleted from this device.";
      await page.getByText(words).waitFor({ timeout: 20_000 });
      await layoutOk(page, LAPTOP, "gone-copy-deleted");
      await waitFor("the copy deleted", async () => (await kept(page)).copies.length === 0 || null);
      // Said once: opened again in this tab, with no copy left, the page is only not available (M3D-OPUS-10).
      await goWithin(page, `/c/${campaign.id}`);
      await page.getByText(words).waitFor({ state: "detached" });
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByText("This page isn't available. It may have been deleted.").waitFor();
      assert.equal(await page.getByText(words).count(), 0);
      // A second page's copy goes when its read answers 404 too.
      const second = await newPage(dm, campaign.id, "lore", "Gone too");
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${second.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.type("Also gone.");
      await waitFor("the copy", () => copyHolds(page, "Also gone."));
      await page.close();
      await db.query("delete from pages where id = $1", [second.id]);
      const again = await openPage(context, `/c/${campaign.id}/pages/${second.id}`);
      await again.getByText(words).waitFor();
      await waitFor("the copy deleted", async () => (await kept(again)).copies.length === 0 || null);
    } finally {
      await context.close();
    }
  });

  test("an editor whose copy a 404 met elsewhere deleted finds its record gone at its next write, reads the page and says it is gone, not that another tab took it (M3D-R4-OPUS-3)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Gone elsewhere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.type("Kept here.");
      await waitFor("the copy", () => copyHolds(page, "Kept here."));
      // The page goes, and a request elsewhere met its 404 and deleted the page's copy, whatever tab holds it.
      await db.query("delete from pages where id = $1", [made.id]);
      await page.evaluate((pageId) => {
        const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
        const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "");
        for (const key of keys) if (key.startsWith("hoard.draft.") && key.endsWith(pageId)) storage.removeItem(key);
      }, made.id);
      await page.keyboard.type(" And more.");
      await page.getByText("This page isn't available. It may have been deleted.").waitFor({ timeout: 20_000 });
      assert.equal(await page.getByText("Editing moved to another tab.", { exact: false }).count(), 0);
    } finally {
      await context.close();
    }
  });

  test("a Player made a Viewer keeps the copy, sees You can't edit this page any more with Copy my text and Discard my changes, and at the next opening too", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const made = await newPage(player, campaign.id, "lore", "My notes");
    const context = await newContext(PHONE, player);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).tap();
      await page.keyboard.type("Before the change.");
      await waitFor("the copy", () => copyHolds(page, "Before the change."));
      await db.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email]);
      await page.unrouteAll({ behavior: "wait" });
      const words = "You can't edit this page any more. Your unsaved changes are kept on this device.";
      await page.getByText(words).waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Copy my text" }).waitFor();
      await page.getByRole("button", { name: "Discard my changes" }).waitFor();
      await waitFor("read only", async () => (await editorOf(page).getAttribute("contenteditable")) === "false" || null);
      assert.ok(await copyHolds(page, "Before the change."));
      await layoutOk(page, PHONE, "read-only-kept");
      // The next opening shows the copy's text read only, with the same words.
      await page.reload();
      await page.getByText(words).waitFor();
      await editorOf(page).getByText("Before the change.").waitFor();
      // It asks first, under the line, whose buttons stay where they were, so Copy my text is never where the red one opens
      // and a second tap in the same place only puts the question away. Cancel keeps the copy and gives the focus back.
      const [copyMine, discard] = [page.getByRole("button", { name: "Copy my text" }), page.getByRole("button", { name: "Discard my changes" }).first()];
      const places = () => Promise.all([copyMine.boundingBox(), discard.boundingBox()]);
      const before = await places();
      await discard.tap();
      const step = page.getByRole("group", { name: "Discard your changes to this page? This can't be undone." });
      await step.waitFor();
      assert.equal(await focusedText(page), "Discard your changes to this page? This can't be undone.", "the question has the focus");
      assert.deepEqual(await places(), before, "nothing moved");
      const asks = await step.boundingBox();
      assert.ok(asks && before[0] && before[1] && asks.y >= Math.max(before[0].y + before[0].height, before[1].y + before[1].height), "the question stands under both");
      await layoutOk(page, PHONE, "read-only-discard");
      await discard.tap();
      await step.waitFor({ state: "detached" });
      assert.ok(await copyHolds(page, "Before the change."), "a second tap in the same place discards nothing");
      await discard.tap();
      await step.getByRole("button", { name: "Cancel" }).tap();
      await step.waitFor({ state: "detached" });
      assert.equal(await focusedText(page), "Discard my changes");
      assert.ok(await copyHolds(page, "Before the change."), "Cancel keeps it");
      await discard.tap();
      await step.getByRole("button", { name: "Discard my changes" }).tap();
      await waitFor("the copy deleted", async () => (await kept(page)).copies.length === 0 || null);
      await waitFor("the stored page", async () => (await editorOf(page).getByText("Before the change.").count()) === 0 || null);
      assert.equal(await page.getByText(words).count(), 0);
    } finally {
      await context.close();
    }
  });

  /**
   * A page Bree has open with "Typed before the trash." in it and in this
   * device's copy, none of it sent, as the page's next read finds it in the
   * trash. The tab's clock is held between the copy's write, 300 ms after
   * the typing, and the save, due after a second, so the read always lands
   * between them. `unkept` is typed after that and `before` ms before the
   * read, and the device refuses to keep it (`REFUSES_MORE`): on its own
   * write after 300 ms, or only as the closing editor writes the copy.
   * `mention` is a page picked from the menu after it.
   */
  async function trashedOverTyping(context: BrowserContext, account: TestAccount, path: string, pageId: string, unkept = "", before = 400, mention = ""): Promise<Page> {
    const page = await context.newPage();
    const watch = new ConsoleWatch();
    watch.attach(page);
    consoles.push(watch);
    await page.clock.install();
    await page.goto(server.origin + path);
    await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
    await adopted(page);
    await page.clock.pauseAt(Date.now() + 60_000);
    const saves: string[] = [];
    page.on("request", (req) => void (req.url().endsWith("/body") && saves.push(req.url())));
    await editorOf(page).click();
    await page.keyboard.type("Typed before the trash.");
    await page.clock.runFor(400);
    await waitFor("the copy", () => copyHolds(page, "Typed before the trash."));
    if (unkept !== "") {
      await page.keyboard.type(unkept);
      if (mention !== "") {
        await page.keyboard.type(`@${mention}`);
        await page.clock.runFor(300);
        await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: mention }).first().waitFor();
        await page.keyboard.press("Enter");
        await editorOf(page).locator(".hoard-mention-link").waitFor();
      }
      await page.clock.runFor(before);
      assert.ok(await copyHolds(page, "Typed before the trash."), "the older copy stays");
      assert.equal(await copyHolds(page, unkept), false);
    }
    assert.deepEqual(saves, [], "no save went yet");
    await db.query("update pages set trashed_at = now(), trashed_by = (select id from users where email = $2) where id = $1", [pageId, account.email]);
    await shownAgain(page);
    await page.getByText("Bree moved this page to the trash while you were writing. Restore it to keep your changes.").waitFor();
    // Past the closing editor's wait for its last save, whose answer once took the words from the screen.
    await page.clock.runFor(11_000);
    await page.clock.resume();
    return page;
  }

  /** That the words show, read only, and that **Copy my text** copies them. */
  async function wordsToCopy(page: Page, words: string): Promise<void> {
    assert.equal((await editorOf(page).innerText()).trim(), words);
    assert.equal(await editorOf(page).getAttribute("contenteditable"), "false");
    assert.equal(await status(page), "Not saved");
    await page.evaluate(() => (globalThis as unknown as { navigator: { clipboard: { writeText(text: string): Promise<void> } } }).navigator.clipboard.writeText("before"));
    await page.getByRole("button", { name: "Copy my text" }).click();
    await page.getByText("Your text is copied.", { exact: false }).waitFor();
    const copied = await page.evaluate(() => (globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }).navigator.clipboard.readText());
    assert.equal(copied.trim(), words);
  }

  test("words typed and in this device's copy, not yet sent as the page's read finds it in the trash, stay on screen and in Copy my text, also after leaving the page, and Restore page saves them", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Under it");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await trashedOverTyping(context, dm, path, made.id);
      await wordsToCopy(page, "Typed before the trash.");
      await layoutOk(page, LAPTOP, "trashed-over-typing");
      await goWithin(page, `/c/${campaign.id}`);
      await waitFor("the page closed", async () => (await editorOf(page).count()) === 0 || null);
      await goWithin(page, path);
      await editorOf(page).waitFor();
      await wordsToCopy(page, "Typed before the trash.");
      await page.getByRole("button", { name: "Restore page" }).click();
      await waitFor("the words stored", async () => (await storedText(made.id)).text.includes("Typed before the trash.") || null);
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
      assert.equal((await editorOf(page).innerText()).trim(), "Typed before the trash.");
    } finally {
      await context.close();
    }
  });

  // A device that keeps a copy of the page until it holds the words typed last, which it refuses.
  const REFUSES_MORE = `
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (String(key).startsWith("hoard.draft.") && String(value).includes("And more.")) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  `;
  for (const left of [false, true]) {
    test(`words the device refused to keep are not replaced by the copy's older ones on Restore page${left ? ", after leaving the page too" : ""}, and nothing says this device keeps them (TYP-OPUS-4)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Under it");
      const path = `/c/${campaign.id}/pages/${made.id}`;
      const context = await newContext(LAPTOP, dm, REFUSES_MORE);
      try {
        const page = await trashedOverTyping(context, dm, path, made.id, " And more.", left ? 400 : 100);
        const words = "Typed before the trash. And more.";
        if (left) {
          await goWithin(page, `/c/${campaign.id}`);
          await waitFor("the page closed", async () => (await editorOf(page).count()) === 0 || null);
          await goWithin(page, path);
          await editorOf(page).waitFor();
        }
        await wordsToCopy(page, words);
        assert.equal(await page.getByText("kept on this device", { exact: false }).count(), 0);
        await page.getByRole("button", { name: "Restore page" }).click();
        await waitFor("the words stored", async () => (await storedText(made.id)).text.includes(words) || null);
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
        assert.equal((await editorOf(page).innerText()).trim(), words);
        assert.equal(await page.getByRole("button", { name: "Keep my version" }).count(), 0);
      } finally {
        await context.close();
      }
    });
  }

  for (const [name, refuses] of [
    ["the words typed last", REFUSES_MORE],
    // Every write but a page's own release, so the editor never gets the older copy to write into.
    ["any copy", `
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (String(key).startsWith("hoard.draft.") && globalThis.deviceIsFull) throw new DOMException("full", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    `],
  ] as const) {
    test(`words typed while saves fail, on a device that refuses to keep ${name}, are still the page's text once it is left and opened again, not an older copy's (TYP-OPUS-4)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Under it");
      const path = `/c/${campaign.id}/pages/${made.id}`;
      const context = await newContext(LAPTOP, dm, refuses);
      try {
        const page = await openPage(context, name === "any copy" ? `/c/${campaign.id}` : path);
        await adopted(page);
        await savesFail(page);
        if (name === "any copy") {
          // An older text of another opening, which waits for the person.
          const older = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "An older text." }] }] };
          await seedCopy(page, made.id, campaign.id, { baseRev: 0, body: older, stuck: "conflict" });
          await page.evaluate(() => void ((globalThis as unknown as { deviceIsFull: boolean }).deviceIsFull = true));
          await goWithin(page, path);
        }
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await editorOf(page).click();
        await page.keyboard.type("Typed before the trash.");
        if (name !== "any copy") await waitFor("the copy", () => copyHolds(page, "Typed before the trash."));
        await page.keyboard.type(" And more.");
        const words = "Typed before the trash. And more.";
        await waitFor("the words on screen", async () => (await editorOf(page).innerText()).trim() === words || null);
        await goWithin(page, `/c/${campaign.id}`);
        await waitFor("the page closed", async () => (await editorOf(page).count()) === 0 || null);
        await sleep(500);
        assert.equal(await copyHolds(page, "And more."), false);
        await page.evaluate(() => void ((globalThis as unknown as { deviceIsFull: boolean }).deviceIsFull = false));
        await page.unroute("**/body");
        await goWithin(page, path);
        await waitFor("the words stored", async () => (await storedText(made.id)).text.includes(words) || null);
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
        assert.equal((await editorOf(page).innerText()).trim(), words);
      } finally {
        await context.close();
      }
    });
  }

  test("a mention made with words the device refused to keep still names its page after the page is left, and Restore page stores it with them (TYP-OPUS-9)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const made = await newPage(dm, campaign.id, "lore", "Under it");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const context = await newContext(LAPTOP, dm, REFUSES_MORE);
    try {
      const page = await trashedOverTyping(context, dm, path, made.id, " And more. ", 400, "Mira Vell");
      await goWithin(page, `/c/${campaign.id}`);
      await waitFor("the page closed", async () => (await editorOf(page).count()) === 0 || null);
      await goWithin(page, path);
      await editorOf(page).waitFor();
      await page.getByRole("button", { name: "Restore page" }).click();
      await waitFor("the words stored", async () => (await storedText(made.id)).text.includes("And more.") || null);
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
      const { rows } = await db.query<{ target: string }>("select target_page_id as target from page_links where source_page_id = $1 and detached_at is null", [made.id]);
      assert.deepEqual(rows, [{ target: mira.id }]);
      await editorOf(page).locator(".hoard-mention-link", { hasText: "Mira Vell" }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a title waiting behind a save, over a campaign archived and reopened before that save's answer, stays in this device's copy and is stored (TYP-OPUS-2)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "place", "Saltmere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await adopted(page);
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let out = false;
      await page.route("**/body", async (route) => {
        out = true;
        await held;
        await route.continue();
      });
      await editorOf(page).click();
      await page.keyboard.type("A save on its way.");
      await waitFor("the save out", () => out || null);
      await page.getByRole("textbox", { name: "Title" }).fill("Saltmere Ruins");
      await waitFor("the copy", () => copyHolds(page, '"title":"Saltmere Ruins"'));
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await shownAgain(page);
      await waitFor("the editor gone", async () => (await editorOf(page).count()) === 0 || null);
      await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
      await shownAgain(page);
      // Longer than the copy's own pause, in which it was emptied.
      await sleep(1_500);
      assert.ok(await copyHolds(page, '"title":"Saltmere Ruins"'), "the title is still in the copy");
      release();
      await waitFor("the title stored", async () => (await db.query<{ title: string }>("select title from pages where id = $1", [made.id])).rows[0]?.title === "Saltmere Ruins" || null);
      await waitFor("nothing kept on the device", async () => (await kept(page)).copies.length === 0 || null);
    } finally {
      await context.close();
    }
  });

  test("once another tab of this device restored the page and saved those words, this tab shows them as Saved and offers no Keep my version", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Under it");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await trashedOverTyping(context, dm, path, made.id);
      const other = await openPage(context, path);
      await other.getByRole("button", { name: "Restore page" }).click();
      await waitFor("the words stored", async () => (await storedText(made.id)).text.includes("Typed before the trash.") || null);
      await waitFor("the other tab's Saved", async () => (await status(other)) === "Saved" || null);
      const { rev } = await storedText(made.id);
      await other.close();
      await shownAgain(page);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
      assert.equal(await page.getByRole("button", { name: "Keep my version" }).count(), 0);
      assert.equal((await editorOf(page).innerText()).trim(), "Typed before the trash.");
      assert.equal((await storedText(made.id)).rev, rev, "nothing went again");
    } finally {
      await context.close();
    }
  });

  test("once another device restored the page and wrote on it, Keep my version keeps the words typed here", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("esk"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const made = await newPage(dm, campaign.id, "lore", "Under it");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const context = await newContext(LAPTOP, dm);
    const elsewhere = await newContext(LAPTOP, other);
    try {
      const page = await trashedOverTyping(context, dm, path, made.id);
      const theirs = await openPage(elsewhere, path);
      assert.equal((await editorOf(theirs).innerText()).trim(), "", "the words are on the first device alone");
      await theirs.getByRole("button", { name: "Restore" }).first().click();
      await theirs.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(theirs).click();
      await theirs.keyboard.type("Written elsewhere.");
      await waitFor("the other device's words", async () => (await storedText(made.id)).text.includes("Written elsewhere.") || null);
      await shownAgain(page);
      await page.getByText("This page changed somewhere else while you were writing. Your version is kept on this device.").waitFor();
      assert.equal((await editorOf(page).innerText()).trim(), "Typed before the trash.");
      await page.getByRole("button", { name: "Keep my version" }).click();
      await waitFor("the words stored", async () => (await storedText(made.id)).text.includes("Typed before the trash.") || null);
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
      assert.equal((await editorOf(page).innerText()).trim(), "Typed before the trash.");
    } finally {
      await elsewhere.close();
      await context.close();
    }
  });

  test("a title stored after its page was left leaves this device's copy, so nothing goes over a name another DM gave the page since", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "place", "Saltmere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const answers: number[] = [];
      await page.route("**/properties", async (route) => {
        await held;
        await route.continue();
      });
      page.on("response", (res) => void (res.url().endsWith("/properties") && answers.push(res.status())));
      await page.getByRole("textbox", { name: "Title" }).fill("Saltmere Ruins");
      await goWithin(page, `/c/${campaign.id}/places`);
      await waitFor("the page closed", async () => (await editorOf(page).count()) === 0 || null);
      await waitFor("the copy, kept while the title's answer is out", () => copyHolds(page, "Saltmere Ruins"));
      release();
      await waitFor("the title's answer", () => answers.length > 0 || null);
      assert.deepEqual(answers, [200]);
      await waitFor("nothing kept on the device", async () => (await kept(page)).copies.length === 0 || null);
      await db.query("update pages set title = 'Drowned Saltmere' where id = $1", [made.id]);
      // The page's next opening is what sends a copy left behind, as the tab shown again does.
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await waitFor("the newer name", async () => (await page.getByRole("textbox", { name: "Title" }).inputValue()) === "Drowned Saltmere" || null);
      await sleep(1_500);
      assert.deepEqual(answers, [200], "nothing went again");
      assert.equal((await db.query<{ title: string }>("select title from pages where id = $1", [made.id])).rows[0]?.title, "Drowned Saltmere");
    } finally {
      await context.close();
    }
  });

  for (const next of ["the background send", "the page's next opening"] as const) {
    test(`a title whose answer never came before its tab closed waits beside the page once another DM renamed it, by ${next}, while the text and fields typed with it are saved`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "place", "Saltmere");
      const path = `/c/${campaign.id}/pages/${made.id}`;
      const context = await newContext(PHONE, dm);
      try {
        const first = await openPage(context, path);
        await first.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await adopted(first);
        // Nothing this tab sends is ever answered, nor reaches the server.
        for (const route of ["**/body", "**/properties"]) await first.route(route, () => undefined);
        await addField(first, "Status");
        await first.getByLabel("Status", { exact: true }).selectOption("destroyed");
        await editorOf(first).tap();
        await first.keyboard.type("Typed with the title.");
        await first.getByRole("textbox", { name: "Title" }).fill("Saltmere Ruins");
        await first.getByRole("textbox", { name: "Title" }).blur();
        for (const typed of ["Typed with the title.", '"status":"destroyed"', "Saltmere Ruins"]) await waitFor(`${typed} in the copy`, () => copyHolds(first, typed));
        await first.close({ runBeforeUnload: false });
        await db.query("update pages set title = 'Drowned Saltmere' where id = $1", [made.id]);
        const page = await openPage(context, next === "the background send" ? `/c/${campaign.id}` : path);
        await waitFor("the text stored", async () => (await storedText(made.id)).text.includes("Typed with the title.") || null);
        await waitFor("the field stored", async () => (await storedField(made.id, "status")) === "destroyed" || null);
        if (next === "the background send") {
          await waitFor("the title kept apart", () => copyHolds(page, "changed on another device"));
          await goWithin(page, path);
        }
        const words = "Changing the title to Saltmere Ruins wasn't saved. This page's title changed on another device. It's kept on this device.";
        await page.getByText(words).waitFor();
        assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), "Drowned Saltmere");
        assert.equal((await db.query<{ title: string }>("select title from pages where id = $1", [made.id])).rows[0]?.title, "Drowned Saltmere");
        await layoutOk(page, PHONE, `title-changed-${next === "the background send" ? "sent" : "opened"}`);
        await page.getByRole("button", { name: "Discard", exact: true }).tap();
        await page.getByRole("group", { name: "Discard this change to Title? This can't be undone." }).getByRole("button", { name: "Discard", exact: true }).tap();
        await waitFor("nothing kept on the device", async () => (await kept(page)).copies.length === 0 || null);
        assert.equal(await page.getByText(words).count(), 0);
      } finally {
        await context.close();
      }
    });
  }

  test("a background send that meets a conflict leaves 1 page not saved in the header, whose link opens the page with Keep my version", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const context = await newContext(PHONE, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await context.setOffline(true);
      await editorOf(page).tap();
      await page.keyboard.type("Mine, written offline.");
      await waitFor("the copy", () => copyHolds(page, "Mine, written offline."));
      await page.close();
      // Another device saves the page meanwhile.
      const elsewhere = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Theirs." }] }] };
      await db.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [made.id, JSON.stringify(elsewhere)]);
      await context.setOffline(false);
      const home = await openPage(context, `/c/${campaign.id}`);
      await home.getByRole("link", { name: "1 page not saved" }).waitFor({ timeout: 20_000 });
      await layoutOk(home, PHONE, "one-page-not-saved");
      await home.getByRole("link", { name: "1 page not saved" }).tap();
      await home.getByText("This page changed somewhere else while you were writing. Your version is kept on this device.").waitFor();
      await editorOf(home).getByText("Mine, written offline.").waitFor();
      await home.getByRole("button", { name: "Keep my version" }).tap();
      await waitFor("mine stored", async () => (await storedText(made.id)).text.includes("Mine, written offline.") || null);
      await waitFor("the header line gone", async () => (await home.getByRole("link", { name: "1 page not saved" }).count()) === 0 || null);
      assert.deepEqual((await kept(home)).copies, []);
    } finally {
      await context.close();
    }
  });

  test("the header's line of pages not saved is plain words with one sign before them and links, and nothing in it is red, since it takes nothing away", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const titles = ["The charter of the Lantern Guild, as sealed in the year of the long tide", "Old Tam"];
    const ids = [];
    for (const title of titles) ids.push((await newPage(dm, campaign.id, "lore", title)).id);
    for (const size of [PHONE, LAPTOP]) {
      const context = await newContext(size, dm);
      try {
        const page = await openPage(context, `/c/${campaign.id}`);
        await adopted(page);
        await seedCopy(page, ids[0]!, campaign.id, { title: titles[0], props: { title: titles[0] }, stuck: "conflict" });
        await page.reload();
        const line = page.getByRole("status").filter({ hasText: "not saved" });
        const looks = () =>
          line.evaluate((el) => {
            const w = globalThis as unknown as { getComputedStyle(el: object): { color: string } };
            const all = [...(el as unknown as { querySelectorAll(s: string): Iterable<{ tagName: string; closest(s: string): object | null }> }).querySelectorAll("*")];
            return { colors: [...new Set(all.map((part) => w.getComputedStyle(part).color))], signs: all.filter((part) => part.tagName === "svg" && part.closest("[data-arrow]") === null).length };
          });
        const plain = (found: { colors: string[]; signs: number }) => {
          assert.ok(!found.colors.includes(RED), JSON.stringify(found));
          assert.equal(found.signs, 1, JSON.stringify(found));
        };
        await line.getByRole("link", { name: "1 page not saved" }).waitFor();
        plain(await looks());
        await layoutOk(page, size, "one-not-saved");

        await seedCopy(page, ids[1]!, campaign.id, { title: titles[1], props: { title: titles[1] }, stuck: "refused" });
        await page.reload();
        const button = line.getByRole("button", { name: "2 pages not saved" });
        await button.click();
        assert.equal(await button.getAttribute("aria-expanded"), "true");
        await line.getByRole("link").nth(1).waitFor();
        assert.deepEqual((await line.getByRole("link").allTextContents()).sort(), [...titles].sort());
        plain(await looks());
        await layoutOk(page, size, "two-not-saved");
        await line.getByRole("link", { name: "Old Tam" }).click();
        await page.waitForURL(`${server.origin}/c/${campaign.id}/pages/${ids[1]}`);
      } finally {
        await context.close();
      }
    }
  });

  test("a device that refuses to keep a copy says so while offline and while the server can't be reached, and the edit still saves once either is back", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Full device");
    // A device out of room: every write of a copy throws.
    const full = `
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (String(key).startsWith("hoard.draft.") && !String(value).includes('"edits":null')) throw new DOMException("full", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    `;
    const context = await newContext(PHONE, dm, full);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await editorOf(page).tap();
      await context.setOffline(true);
      await page.keyboard.type("Only in this tab.");
      await waitFor("the words", async () => (await status(page)) === "Offline, and this device couldn't keep a copy. Keep this page open until you're back online." || null);
      await layoutOk(page, PHONE, "could-not-keep");
      await context.setOffline(false);
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("Only in this tab.") || null);

      // Online, with a server that can't be reached, it says that in place of Offline (D-261225-25).
      await page.route("**/body", (route) => route.abort("connectionrefused"));
      await page.keyboard.type(" Still.");
      await waitFor("the words", async () => (await status(page)) === "Can't reach the server, and this device couldn't keep a copy. Keep this page open until it's saved." || null);
      await layoutOk(page, PHONE, "unreached-not-kept");
      await page.unrouteAll({ behavior: "wait" });
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("Still.") || null);
    } finally {
      await context.close();
    }
  });

  test("Edit here inside the 300 ms window, from a holder whose saves fail, hands the newest typing over in the copy, which the new holder sends", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Two tabs");
    const context = await newContext(LAPTOP, dm);
    try {
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByText("This page is open for editing in another tab.").waitFor();
      // Saves fail in the holder, so only the copy carries what it typed, and Edit here comes at once after the typing,
      // before the copy's own 300 ms write.
      await savesFail(first);
      await editorOf(first).click();
      await first.keyboard.type("Handed over.");
      await second.getByRole("button", { name: "Edit here" }).click();
      await first.getByText("Editing moved to another tab.").waitFor();
      await editorOf(second).getByText("Handed over.").waitFor();
      await waitFor("stored from the second tab", async () => (await storedText(made.id)).text.includes("Handed over.") || null);
      await waitFor("Saved", async () => (await status(second)) === "Saved" || null);
      assert.deepEqual((await kept(second)).copies, [], "nothing unsaved is left on the device");
    } finally {
      await context.close();
    }
  });

  test("a sign-out and a sign-in as another DM in another tab, while a body save is held, reach this tab at once: it deletes its copy, shows Sign in, and nothing of the save is stored", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("esk"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const made = await newPage(dm, campaign.id, "lore", "The Hidden Vault");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      await page.route("**/body", async (route) => {
        reached();
        await held;
        await route.continue();
      });
      await editorOf(page).click();
      await page.keyboard.type("Typed before the switch.");
      await out;
      await waitFor("the copy", () => copyHolds(page, "Typed before the switch."));
      const second = await openPage(context, "/campaigns");
      await second.getByRole("button", { name: "Account: Bree" }).click();
      await second.getByRole("button", { name: "Sign out" }).click();
      await second.getByText("Changes to The Hidden Vault aren't saved yet. Signing out deletes them from this device.").waitFor();
      await second.getByRole("button", { name: "Sign out anyway" }).click();
      await second.waitForURL(`${server.origin}/signin`);
      // The first tab heard it, before any sign-in: it left the page, and the device holds nothing of Bree's.
      await page.waitForURL((url) => url.pathname === "/signin");
      assert.deepEqual(await kept(page), { epoch: false, copies: [], records: 0 });
      await signInHere(second, other);
      release();
      await page.unrouteAll({ behavior: "wait" });
      await sleep(1_500);
      assert.equal((await storedText(made.id)).text.includes("Typed before the switch."), false);
      assert.equal((await storedText(made.id)).rev, 0);
      assert.equal((await kept(second)).copies.length, 0);
    } finally {
      await context.close();
    }
  });

  test("an offline field change is kept apart when another device changed the type, with Copy my text and Discard (M3-ASTRA-10)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "person", "Corin Ash");
    const context = await newContext(PHONE, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await context.setOffline(true);
      const panel = await detailsOf(page);
      await panel.getByRole("button", { name: "Add Status", exact: true }).tap();
      await page.getByLabel("Status", { exact: true }).selectOption("dead");
      await waitFor("the copy", () => copyHolds(page, '"status":"dead"'));
      await page.close();
      // Another device makes the page a Handout, which has no Status.
      const become = async (type: string) => {
        const changed = await fetch(`${server.origin}/api/campaigns/${campaign.id}/pages/${made.id}/type`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(dm) },
          body: JSON.stringify({ type }),
        });
        assert.equal(changed.status, 200);
      };
      await become("handout");
      await context.setOffline(false);
      const again = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      const words = "Status isn't part of a Handout any more, so your change to it wasn't saved. It's kept on this device.";
      await again.getByText(words).waitFor({ timeout: 20_000 });
      await again.getByRole("button", { name: "Copy my text" }).waitFor();
      await layoutOk(again, PHONE, "field-kept-apart");
      await waitFor("the page to say Not saved yet", async () => (await status(again)) === "Not saved yet" || null);
      await again.getByRole("button", { name: "Discard", exact: true }).tap();
      const question = "Discard this change to Status? This can't be undone.";
      const step = again.getByRole("group", { name: question });
      await step.waitFor();
      assert.equal(await focusedText(again), question);
      await again.getByRole("button", { name: "Copy my text" }).waitFor();
      await step.getByRole("button", { name: "Cancel" }).tap();
      await step.waitFor({ state: "detached" });
      assert.equal(await focusedText(again), "Discard");
      assert.equal((await kept(again)).copies.length, 1, "Cancel keeps it");
      // A Person again, which has a Status: the line goes on keeping the change, and gives no reason that isn't so any more.
      await become("person");
      await again.reload();
      const back = again.getByText("Your change to Status wasn't saved. It's kept on this device.", { exact: true });
      await back.waitFor({ timeout: 20_000 });
      assert.equal(await again.getByText("isn't part of", { exact: false }).count(), 0);
      await waitFor("the page to say Not saved yet still", async () => (await status(again)) === "Not saved yet" || null);
      await layoutOk(again, PHONE, "field-back");
      await again.getByRole("button", { name: "Discard", exact: true }).tap();
      await layoutOk(again, PHONE, "field-discard");
      await step.getByRole("button", { name: "Discard", exact: true }).tap();
      await waitFor("the line gone", async () => (await back.count()) === 0 || null);
      await waitFor("the page to say Saved", async () => (await status(again)) === "Saved" || null);
      await waitFor("the copy deleted", async () => (await kept(again)).copies.length === 0 || null);
    } finally {
      await context.close();
    }
  });

  test("after Use the newer page, an edit and a reload show the newer page with the edit, no header line and no old body on the device (M3D-ASTRA-03)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await context.setOffline(true);
      await editorOf(page).click();
      await page.keyboard.type("Mine, offline.");
      await waitFor("the copy", () => copyHolds(page, "Mine, offline."));
      const elsewhere = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Theirs." }] }] };
      await db.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [made.id, JSON.stringify(elsewhere)]);
      await context.setOffline(false);
      await page.getByText("This page changed somewhere else while you were writing. Your version is kept on this device.").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Use the newer page" }).click();
      await page.getByRole("button", { name: "Delete my changes" }).click();
      await editorOf(page).getByText("Theirs.").waitFor();
      await waitFor("the old body gone from the device", async () => !(await copyHolds(page, "Mine, offline.")) || null);
      await editorOf(page).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" And more.");
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("And more.") || null);
      await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
      await page.reload();
      await editorOf(page).getByText("Theirs. And more.").waitFor();
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await sleep(500);
      assert.equal(await editorOf(page).getByText("Mine, offline.").count(), 0);
      assert.equal(await page.getByRole("link", { name: /not saved/ }).count(), 0, "no header line");
      assert.equal(await page.getByText("This page changed somewhere else while you were writing.", { exact: false }).count(), 0);
      assert.deepEqual((await kept(page)).copies, []);
    } finally {
      await context.close();
    }
  });

  test("another device's body shown again when the tab is shown keeps a copy of its own, so an offline edit after it is kept on the device (M3D-ASTRA-03)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const elsewhere = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "From another device." }] }] };
      await db.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [made.id, JSON.stringify(elsewhere)]);
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await editorOf(page).getByText("From another device.").waitFor();
      await context.setOffline(true);
      await editorOf(page).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" Then offline.");
      await waitFor("the offline status", async () => (await status(page)) === "Offline, saved on this device" || null);
      await waitFor("the copy", () => copyHolds(page, "Then offline."));
      await context.setOffline(false);
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("Then offline.") || null);
    } finally {
      await context.close();
    }
  });

  for (const fate of ["a 503", "a lost answer"] as const) {
    test(`a background send that meets ${fate} tries again on its own while the app stays online and in view (M3D-ASTRA-08)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Retried");
      const context = await newContext(LAPTOP, dm);
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await context.setOffline(true);
        await editorOf(page).click();
        await page.keyboard.type("Sent on the second try.");
        await waitFor("the copy", () => copyHolds(page, "Sent on the second try."));
        await page.close();
        let tries = 0;
        await context.route("**/body", async (route: Route) => {
          tries++;
          if (tries > 1) return route.continue();
          if (fate === "a 503") return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' });
          return route.abort("connectionreset");
        });
        await context.setOffline(false);
        const home = await openPage(context, `/c/${campaign.id}`);
        await waitFor("the first try", () => tries >= 1 || null);
        await waitFor("the copy sent", async () => (await storedText(made.id)).text.includes("Sent on the second try.") || null, 20_000);
        assert.equal(tries, 2);
        await waitFor("the copy deleted", async () => (await kept(home)).copies.length === 0 || null);
      } finally {
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    });
  }

  test("Edit here while a background send holds the page waits for its request, then edits with no discard step (M3D-OPUS-9)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Slow send");
    const context = await newContext(LAPTOP, dm);
    try {
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await context.setOffline(true);
      await editorOf(first).click();
      await first.keyboard.type("Sent in the background.");
      await waitFor("the copy", () => copyHolds(first, "Sent in the background."));
      await first.close();
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = false;
      await context.route("**/body", async (route: Route) => {
        reached = true;
        await held;
        await route.continue();
      });
      await context.setOffline(false);
      const home = await openPage(context, `/c/${campaign.id}`);
      await waitFor("the background send out", () => reached || null);
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByText("This page is open for editing in another tab.").waitFor();
      await second.getByRole("button", { name: "Edit here" }).click();
      // The sender answers at once, so no discard step comes while its request is out.
      await sleep(2_500);
      assert.equal(await second.getByRole("button", { name: "Discard and edit here" }).count(), 0);
      release();
      await waitFor("editable", async () => (await editorOf(second).getAttribute("contenteditable")) === "true" || null);
      await editorOf(second).getByText("Sent in the background.").waitFor();
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("Sent in the background.") || null);
      assert.equal(await second.getByText("Edit here and lose the other tab's newest changes?").count(), 0);
      await waitFor("Saved", async () => (await status(second)) === "Saved" || null);
      assert.deepEqual((await kept(home)).copies, []);
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  });

  test("a sign-in after a 401 whose binding request fails takes up, writes and sends nothing of the account before (M3D-SEC-01)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("esk"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const made = await newPage(dm, campaign.id, "lore", "Two hands");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.type("Bree's words.");
      await waitFor("the copy", () => copyHolds(page, "Bree's words."));
      await db.query("delete from auth_sessions where user_id = (select id from users where email = $1)", [dm.email]);
      await page.unrouteAll({ behavior: "wait" });
      await page.waitForURL((url) => url.pathname === "/signin", { timeout: 20_000 });
      assert.ok(await copyHolds(page, "Bree's words."), "a 401 keeps the copy");
      // The binding request the sign-in asks first gets no answer.
      let refused = 0;
      await page.route("**/api/account", (route: Route) => {
        if (route.request().method() !== "GET" || refused > 0) return route.fallback();
        refused++;
        return route.abort("internetdisconnected");
      });
      await signInHere(page, other);
      await page.getByRole("button", { name: "Account: Esk" }).waitFor();
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      assert.equal(refused, 1);
      await editorOf(page).click();
      await page.keyboard.type("Esk's words.");
      await waitFor("Esk's stored", async () => (await storedText(made.id)).text.includes("Esk's words.") || null);
      await sleep(1_000);
      assert.equal((await storedText(made.id)).text.includes("Bree's words."), false, "nothing of Bree's is sent");
      assert.equal(await editorOf(page).getByText("Bree's words.", { exact: false }).count(), 0, "nor taken up");
      const now = await kept(page);
      assert.equal(
        now.copies.some((c) => c.includes("Bree's words.")),
        false,
        "nor kept",
      );
      assert.equal(now.epoch, false, "no epoch until a matching one is adopted");
    } finally {
      await context.close();
    }
  });

  for (const how of ["removed, then opened through /", "left from Settings"] as const) {
    test(`a campaign ${how} takes its pages' copies with it, a copy holding only kept field values too (M3D-SEC-05)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const player = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, player.email, "player");
      const made = await newPage(player, campaign.id, "lore", "Corin's notes");
      const context = await newContext(LAPTOP, player);
      try {
        const page = await openPage(context, how === "left from Settings" ? `/c/${campaign.id}/settings` : `/c/${campaign.id}`);
        await adopted(page);
        await seedCopy(page, made.id, campaign.id, { kept: [{ key: "status", label: "Status", value: "dead" }] });
        assert.equal((await kept(page)).copies.length, 1);
        if (how === "left from Settings") {
          const card = page.getByRole("region", { name: "Leave campaign" });
          await card.getByRole("button", { name: "Leave campaign" }).click();
          await card.getByRole("button", { name: "Leave", exact: true }).click();
        } else {
          await db.query("delete from campaign_members where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email]);
          await page.goto(`${server.origin}/`);
        }
        await page.waitForURL(`${server.origin}/campaigns`);
        await waitFor("the copy deleted", async () => (await kept(page)).copies.length === 0 || null);
      } finally {
        await context.close();
      }
    });
  }

  for (const why of ["the 21st page", "a device that refuses after the claim"] as const) {
    test(`a property changed offline that the device cannot keep says so, whatever the body's state, on ${why} (M3D-ASTRA-07)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "person", "Corin Ash");
      // Claims, which keep nothing unsaved, still land: only a write of edits throws.
      const refuses = `
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (String(key).startsWith("hoard.draft.") && !String(value).includes('"edits":null')) throw new DOMException("full", "QuotaExceededError");
          return setItem.call(this, key, value);
        };
      `;
      const context = await newContext(LAPTOP, dm, why === "the 21st page" ? undefined : refuses);
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        if (why === "the 21st page") {
          await adopted(page);
          // Twenty pages' copies that wait on the person, so no background send takes them away.
          for (let i = 0; i < 20; i++) await seedCopy(page, `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, campaign.id, { props: { title: `Page ${i + 1}` }, stuck: "conflict" });
          assert.equal((await kept(page)).copies.length, 20);
        }
        await context.setOffline(true);
        await addField(page, "Status");
        await page.getByLabel("Status", { exact: true }).selectOption("dead");
        await waitFor("the words", async () => (await status(page)) === "Offline, and this device couldn't keep a copy. Keep this page open until you're back online." || null);
        assert.equal(await copyHolds(page, '"status":"dead"'), false);
        await layoutOk(page, LAPTOP, `props-not-kept-${why === "the 21st page" ? "21st" : "refused"}`);
        await context.setOffline(false);
        await waitFor("stored", async () => (await storedField(made.id, "status")) === "dead" || null);
      } finally {
        await context.close();
      }
    });
  }

  for (const how of ["before the editor's code is here", "while the editor waits for the page's lock"] as const) {
    test(`a page reloaded in the middle of writing shows the words the device kept, and writing on is no change from somewhere else, when the sender stores them ${how} (PLAY-1)`, async () => {
      const player = await signedUpAccount(server, { displayName: "Corin" });
      const campaign = await newCampaign(server, player, "Lanterns of Vel");
      const made = await newPage(player, campaign.id, "lore", "Corin's notes");
      const context = await newContext(LAPTOP, player);
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await adopted(page);
        // No save lands before the reload, as when it comes within the second after the last letter.
        await page.route("**/body", () => undefined);
        await editorOf(page).click();
        await page.keyboard.type("The bell rang twice");
        await waitFor("the copy", () => copyHolds(page, "The bell rang twice"));
        await page.unrouteAll({ behavior: "ignoreErrors" });
        const waiting: (() => void)[] = [];
        let stored = false;
        await page.route("**/body", async (route) => {
          const answer = await route.fetch();
          // The sender holds the page's lock until it hears the answer.
          if (how.startsWith("while")) await waitFor("the editor's code", () => editorCode || null);
          await route.fulfill({ response: answer });
          stored = true;
          for (const go of waiting.splice(0)) go();
        });
        let editorCode = false;
        await page.route("**/assets/PageEditor-*.js", async (route) => {
          if (how.startsWith("before") && !stored) await new Promise<void>((resolve) => waiting.push(resolve));
          // Past the sender's last step, which lets the page's lock go.
          if (how.startsWith("before")) await waitFor("nothing kept", async () => (await kept(page)).copies.length === 0 || null);
          await route.continue();
          editorCode = true;
        });
        /** What the page said with "Saved" beside it, at each step it drew. */
        await page.addInitScript(`
          globalThis.savedOver = [];
          new MutationObserver(() => {
            const editor = document.querySelector(".hoard-editor [contenteditable=true], .hoard-editor[contenteditable=true]");
            const saved = [...document.querySelectorAll("[role=status], output, span, p")].some((el) => el.textContent.trim() === "Saved");
            if (editor !== null && saved) savedOver.push(editor.textContent);
          }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
        `);
        await page.reload();
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await waitFor("Saved", async () => (await status(page)) === "Saved" || null);
        assert.equal((await editorOf(page).innerText()).trim(), "The bell rang twice");
        const over = await page.evaluate(() => (globalThis as unknown as { savedOver: string[] }).savedOver);
        assert.deepEqual([...new Set(over)].filter((text) => text.trim() !== "The bell rang twice"), [], "Saved shows over the stored words alone");
        await editorOf(page).click();
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.type(", then stopped.");
        await waitFor("all of it stored", async () => (await storedText(made.id)).text.includes("The bell rang twice, then stopped.") || null);
        assert.equal(await page.getByText("This page changed somewhere else", { exact: false }).count(), 0);
        await waitFor("nothing kept on the device", async () => (await kept(page)).copies.length === 0 || null);
      } finally {
        await context.close();
      }
    });
  }

  test("a page whose kept words were just sent and that can't be read again stays read only with its line, and Edit here opens it on those words (PLAY-1)", async () => {
    const player = await signedUpAccount(server, { displayName: "Corin" });
    const campaign = await newCampaign(server, player, "Lanterns of Vel");
    const made = await newPage(player, campaign.id, "lore", "Corin's notes");
    const context = await newContext(LAPTOP, player);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await adopted(page);
      await page.route("**/body", () => undefined);
      await editorOf(page).click();
      await page.keyboard.type("The bell rang twice");
      await waitFor("the copy", () => copyHolds(page, "The bell rang twice"));
      await page.unrouteAll({ behavior: "ignoreErrors" });
      let connected = true;
      await page.route(`**/api/**/pages/${made.id}`, (route) => (connected ? route.continue() : route.abort()));
      await page.route("**/assets/PageEditor-*.js", async (route) => {
        await waitFor("the words sent", async () => ((await storedText(made.id)).text.includes("The bell rang twice") && (await kept(page)).copies.length === 0) || null);
        connected = false;
        await route.continue();
      });
      await page.reload();
      await page.getByText("This page couldn't load its newest changes, so you can't edit it here yet.").waitFor();
      assert.equal(await page.getByRole("button", { name: "Bold", exact: true }).count(), 0);
      await layoutOk(page, LAPTOP, "page-behind");
      connected = true;
      await page.getByRole("button", { name: "Edit here" }).click();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      assert.equal((await editorOf(page).innerText()).trim(), "The bell rang twice");
    } finally {
      await context.close();
    }
  });

  for (const how of ["a reload", "the browser put away"] as const) {
    test(`the letters typed just before ${how} are in the copy, though its 300 ms had not passed (PLAY-1)`, async () => {
      const player = await signedUpAccount(server, { displayName: "Corin" });
      const campaign = await newCampaign(server, player, "Lanterns of Vel");
      const made = await newPage(player, campaign.id, "lore", "Corin's notes");
      const context = await newContext(LAPTOP, player);
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await adopted(page);
        await page.route("**/body", () => undefined);
        await editorOf(page).click();
        await page.keyboard.type("The bell rang");
        await waitFor("the copy", () => copyHolds(page, "The bell rang"));
        // The timer of the copy never comes, as for letters typed in its last moments.
        await page.evaluate(() => {
          const later = globalThis.setTimeout;
          globalThis.setTimeout = ((run: () => void, ms?: number) => (ms === 300 ? 0 : later(run, ms))) as typeof setTimeout;
        });
        await page.keyboard.type(" twice");
        assert.equal(await copyHolds(page, "The bell rang twice"), false);
        if (how === "a reload") {
          await page.unrouteAll({ behavior: "ignoreErrors" });
          // The answer of a server across a network, which a reload waits for with the page still running.
          await page.route(`**/c/${campaign.id}/pages/${made.id}`, async (route) => {
            await new Promise((resolve) => setTimeout(resolve, 150));
            await route.continue();
          });
          await page.reload();
          await waitFor("the words", async () => (await storedText(made.id)).text.includes("The bell rang twice") || null);
          await waitFor("the words on screen", async () => (await editorOf(page).innerText()).trim() === "The bell rang twice" || null);
        } else {
          await page.evaluate(() => {
            const doc = (globalThis as unknown as { document: EventTarget }).document;
            Object.defineProperty(doc, "visibilityState", { value: "hidden", configurable: true });
            doc.dispatchEvent(new Event("visibilitychange"));
          });
          await waitFor("the copy", () => copyHolds(page, "The bell rang twice"));
        }
      } finally {
        await context.close();
      }
    });
  }

  test("text typed into a field that never blurs is in the copy within 300 ms, and goes at the next opening (M3D-ASTRA-06)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "character", "Corin Ash");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await addField(page, "Class and level");
      await page.getByLabel("Class and level", { exact: true }).click();
      await page.keyboard.type("Fighter 3");
      await waitFor("the draft in the copy", () => copyHolds(page, '"drafts":{"fields":{"class":"Fighter 3"}'));
      assert.equal(
        await page.getByLabel("Class and level", { exact: true }).evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement),
        true,
        "the field never blurred",
      );
      assert.equal(await storedField(made.id, "class"), undefined, "nothing was submitted");
      // The tab goes with no chance to submit anything.
      await context.setOffline(true);
      await page.close();
      await context.setOffline(false);
      const again = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await waitFor("stored", async () => (await storedField(made.id, "class")) === "Fighter 3" || null);
      await waitFor("the copy deleted", async () => (await kept(again)).copies.length === 0 || null);
    } finally {
      await context.close();
    }
  });

  test("the sign-out after a password change's late answer deletes the copies, and the signed-out screen says so (D-261202-36)", async () => {
    // Two sign-ups and two sign-ins more from one address meet the server's limits late in the suite.
    await clearLoopbackLimits();
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, corin, "Lanterns of Vel");
    const made = await newPage(corin, campaign.id, "lore", "Corin's notes");
    const context = await newContext(LAPTOP, bree);
    try {
      const page = await openPage(context, "/account");
      // The password change's answer is held, sent from here so its cookie lands only when it is let go.
      const held: Array<() => Promise<void>> = [];
      const hold = async (route: Route) => {
        const request = route.request();
        const headers = Object.fromEntries(Object.entries(await request.allHeaders()).filter(([name]) => !name.startsWith(":") && name !== "host" && name !== "content-length"));
        const res = await fetch(request.url(), { method: request.method(), headers, body: request.postDataBuffer() ?? undefined });
        const body = Buffer.from(await res.arrayBuffer());
        const answer: Record<string, string> = {};
        res.headers.forEach((value, name) => {
          if (name !== "content-encoding" && name !== "content-length" && name !== "transfer-encoding") answer[name] = value;
        });
        held.push(() => route.fulfill({ status: res.status, headers: answer, body }));
      };
      await page.route("**/api/account/password", hold);
      const card = page.getByRole("region", { name: "Password", exact: true });
      await openLine(card);
      await card.getByLabel("Current password").fill(PASSWORD);
      await card.getByLabel("New password").fill("harbor-kettle-otter-lantern-maple");
      await card.getByRole("button", { name: "Change password" }).click();
      await waitFor("the held answer", () => held.length > 0 || null);
      // Late enough that the token the change replaced no longer signs the session out (D-261129-40).
      await db.query("update auth_sessions s set rotated_at = now() - interval '3 minutes' from users u where u.id = s.user_id and u.email = $1", [bree.email]);
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.waitForURL(`${server.origin}/signin`);
      await signInHere(page, corin);
      await page.getByRole("button", { name: "Account: Corin" }).waitFor();
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await savesFail(page);
      await editorOf(page).click();
      await page.keyboard.type("Corin's unsaved.");
      await waitFor("the copy", () => copyHolds(page, "Corin's unsaved."));
      // The sign-out's answer loses its Clear-Site-Data, as in a browser that does not honor it, so the app's own
      // deletion is what the device shows.
      await page.route("**/api/session", async (route: Route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        const response = await route.fetch();
        const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => name !== "clear-site-data"));
        await route.fulfill({ response, headers });
      });
      for (const fulfill of held.splice(0)) await fulfill();
      await page.getByText("This device is signed out, so the unsaved changes kept on it were deleted.").waitFor({ timeout: 20_000 });
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      assert.deepEqual(await kept(page), { epoch: false, copies: [], records: 0 });
      await layoutOk(page, LAPTOP, "late-sign-out-copies-deleted");
    } finally {
      await context.close();
    }
  });

  for (const how of ["Leave", "Delete"] as const) {
    test(`a late ${how} campaign answer, after a sign-out and a sign-in as another member, deletes none of that member's copies there (M3D-SEC-08)`, async () => {
      const bree = await signedUpAccount(server, { displayName: "Bree" });
      const esk = await signedUpAccount(server, { email: newAddress("esk"), displayName: "Esk" });
      // Bree leaves Esk's campaign, or deletes her own, which Esk plays in.
      const dm = how === "Leave" ? esk : bree;
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, (how === "Leave" ? bree : esk).email, "player");
      const made = await newPage(dm, campaign.id, "lore", "Saltmere");
      const context = await newContext(LAPTOP, bree);
      try {
        const page = await openPage(context, `/c/${campaign.id}/settings`);
        // The server acts on the request at once, and only its answer waits.
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let reached = () => {};
        const done = new Promise<void>((resolve) => (reached = resolve));
        await page.route(`**/api/campaigns/${campaign.id}${how === "Leave" ? "/leave" : ""}`, async (route) => {
          if (route.request().method() !== (how === "Leave" ? "POST" : "DELETE")) return route.continue();
          const response = await route.fetch();
          reached();
          await held;
          await route.fulfill({ response });
        });
        const card = page.getByRole("region", { name: `${how} campaign` });
        await card.getByRole("button", { name: `${how} campaign` }).click();
        if (how === "Leave") await card.getByRole("button", { name: "Leave", exact: true }).click();
        else {
          await card.getByLabel("Type the campaign's name to confirm").fill("Lanterns of Vel");
          await card.getByRole("button", { name: "Delete for everyone" }).click();
        }
        await done;
        await page.getByRole("button", { name: "Account: Bree" }).click();
        await page.getByRole("button", { name: "Sign out" }).click();
        await page.waitForURL(`${server.origin}/signin`);
        await signInHere(page, esk);
        await page.waitForURL(`${server.origin}/campaigns`);
        await adopted(page);
        // Esk's copy waits on Esk, so no background send takes it.
        await seedCopy(page, made.id, campaign.id, { props: { title: "Esk's unsaved title" }, stuck: "conflict" });
        release();
        await page.unrouteAll({ behavior: "wait" });
        await sleep(1_000);
        assert.equal(await copyHolds(page, "Esk's unsaved title"), true, "Esk's copy is still on the device");
      } finally {
        await context.close();
      }
    });
  }

  for (const [why, online] of [
    ["the 21st page", false],
    ["a device that refuses after the claim", false],
    ["the 21st page", true],
    ["a device that refuses after the claim", true],
  ] as const) {
    test(`text typed ${online ? "online" : "offline"} into a field that never blurs, which the device cannot keep, says so on ${why} (M3D-ASTRA-07)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "character", "Corin Ash");
      const refuses = `
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (String(key).startsWith("hoard.draft.") && !String(value).includes('"edits":null')) throw new DOMException("full", "QuotaExceededError");
          return setItem.call(this, key, value);
        };
      `;
      const context = await newContext(LAPTOP, dm, why === "the 21st page" ? undefined : refuses);
      try {
        const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        if (why === "the 21st page") {
          await adopted(page);
          for (let i = 0; i < 20; i++) await seedCopy(page, `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, campaign.id, { props: { title: `Page ${i + 1}` }, stuck: "conflict" });
        }
        await addField(page, "Class and level");
        await page.getByLabel("Class and level", { exact: true }).click();
        await context.setOffline(!online);
        await page.keyboard.type("Fighter 3");
        // Online the words say what is wrong without saying offline.
        const words = online ? "This device couldn't keep a copy of your changes. Keep this page open until they're saved." : "Offline, and this device couldn't keep a copy. Keep this page open until you're back online.";
        await waitFor("the words", async () => (await status(page)) === words || null);
        assert.equal(
          await page.getByLabel("Class and level", { exact: true }).evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement),
          true,
          "the field never blurred",
        );
        assert.equal(await copyHolds(page, "Fighter 3"), false);
        await layoutOk(page, LAPTOP, `draft-not-kept-${why === "the 21st page" ? "21st" : "refused"}${online ? "-online" : ""}`);
        await context.setOffline(false);
        await page.keyboard.press("Enter");
        await waitFor("stored", async () => (await storedField(made.id, "class")) === "Fighter 3" || null);
      } finally {
        await context.close();
      }
    });
  }

  for (const what of ["demotion", "404"] as const) {
    test(`a ${what} answered once the campaign's page was left takes a copy of its pages that waits on the person (NL-11)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "character", "Corin Ash");
      const context = await newContext(LAPTOP, dm);
      try {
        const page = await openPage(context, `/c/${campaign.id}`);
        await adopted(page);
        await seedCopy(page, made.id, campaign.id, { props: { title: "Kept apart" }, stuck: "conflict", dm: true });
        const hold = Promise.withResolvers<void>();
        const asked = Promise.withResolvers<void>();
        await page.route(
          `**/api/campaigns/${campaign.id}`,
          async (route) => {
            const response = await route.fetch();
            asked.resolve();
            await hold.promise;
            await route.fulfill(what === "404" ? { status: 404, json: { error: "not_found" } } : { response, json: { ...((await response.json()) as object), role: "player" } });
          },
          { times: 1 },
        );
        await shownAgain(page);
        await asked.promise;
        await goWithin(page, "/campaigns");
        await page.getByRole("heading", { name: "Your campaigns" }).waitFor();
        assert.equal(await copyHolds(page, "Kept apart"), true);
        hold.resolve();
        await waitFor("the copy gone", async () => !(await copyHolds(page, "Kept apart")) || null);
      } finally {
        await context.close();
      }
    });
  }

  test("a demotion answered after / read the campaign as its DM's takes no copy of its pages, before the campaign's own read answers (NL-12)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "character", "Corin Ash");
    const context = await newContext(LAPTOP, dm);
    const [older, own] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    try {
      const page = await openPage(context, `/c/${campaign.id}`);
      await adopted(page);
      // Shown, it is the campaign / opens.
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().waitFor();
      await seedCopy(page, made.id, campaign.id, { props: { title: "Kept apart" }, stuck: "conflict", dm: true });
      let asked = 0;
      await page.route(`**/api/campaigns/${campaign.id}`, async (route) => {
        const n = ++asked;
        const response = await route.fetch();
        if (n > 2) await own.promise;
        if (n !== 1) return route.fulfill({ response });
        await older.promise;
        await route.fulfill({ response, json: { ...((await response.json()) as object), role: "player" } });
      });
      await shownAgain(page);
      await waitFor("the older request", () => asked === 1);
      await goWithin(page, "/");
      await waitFor("the campaign's own request", () => asked === 3);
      const late = page.waitForResponse((res) => new URL(res.url()).pathname === `/api/campaigns/${campaign.id}`);
      older.resolve();
      await (await late).finished();
      await sleep(500);
      assert.equal(await copyHolds(page, "Kept apart"), true);
    } finally {
      own.resolve();
      await context.close();
    }
  });

  test("copies that wait on the person, on a conflict or a refusal, load no sending code (M3D-R2-OPUS-3)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, "/campaigns");
      const loaded: string[] = [];
      page.on("request", (request) => {
        if (/\/assets\/copySender-/.test(new URL(request.url()).pathname)) loaded.push(request.url());
      });
      await adopted(page);
      await seedCopy(page, "00000000-0000-4000-8000-000000000001", campaign.id, { props: { title: "Kept apart" }, stuck: "conflict" });
      await seedCopy(page, "00000000-0000-4000-8000-000000000002", campaign.id, { props: { title: "Refused" }, stuck: "refused" });
      // Back online, and the tab shown again, are when the sender looks for copies to send.
      await page.evaluate(() => {
        const w = globalThis as unknown as { dispatchEvent(e: unknown): boolean; Event: new (type: string) => unknown; document: { dispatchEvent(e: unknown): boolean } };
        w.dispatchEvent(new w.Event("online"));
        w.document.dispatchEvent(new w.Event("visibilitychange"));
      });
      await sleep(1_000);
      assert.deepEqual(loaded, []);
      assert.equal((await kept(page)).copies.length, 2);
    } finally {
      await context.close();
    }
  });

  test("a tab whose take-up waits on its read while another tab takes the page and edits neither takes up the copy nor edits (M3D-ASTRA-17)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Two takers");
    const context = await newContext(LAPTOP, dm);
    try {
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByText("This page is open for editing in another tab.").waitFor();
      // The first tab's read of the page, after it gets the page with Edit here, waits.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      await first.route(`**/api/campaigns/${campaign.id}/pages/${made.id}`, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        reached();
        await held;
        await route.continue();
      });
      await first.getByRole("button", { name: "Edit here" }).click();
      await out;
      // Meanwhile the second tab takes the page back and edits.
      await second.getByRole("button", { name: "Edit here" }).click();
      await first.getByText("Editing moved to another tab.").waitFor();
      await second.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await editorOf(second).click();
      await second.keyboard.type("Second's words.");
      release();
      await first.unrouteAll({ behavior: "wait" });
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("Second's words.") || null);
      await second.keyboard.type(" And more.");
      await waitFor("stored again", async () => (await storedText(made.id)).text.includes("And more.") || null);
      await sleep(500);
      assert.equal(await editorOf(first).getAttribute("contenteditable"), "false", "the first tab does not edit");
      assert.equal(await first.getByText("Editing moved to another tab.").count(), 1);
      assert.equal(await editorOf(second).getAttribute("contenteditable"), "true", "the second tab still edits");
      assert.equal(await second.getByText("Editing moved to another tab.", { exact: false }).count(), 0);
    } finally {
      await context.close();
    }
  });

  test("a take-up whose hold went while it waited on its read, then came back with Edit here, neither takes up the copy nor edits before the newer take-up's own read (M3D-ASTRA-23, M3D-SEC-13)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Taken twice");
    const context = await newContext(LAPTOP, dm);
    try {
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByText("This page is open for editing in another tab.").waitFor();
      // Each of the first tab's reads of the page, after it gets the page with Edit here, waits until released.
      const gates: Array<() => void> = [];
      const reached: Array<() => void> = [];
      const out = [0, 1].map((i) => new Promise<void>((resolve) => (reached[i] = resolve)));
      let reads = 0;
      await first.route(`**/api/campaigns/${campaign.id}/pages/${made.id}`, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const n = reads++;
        if (n > 1) return route.continue();
        await new Promise<void>((resolve) => {
          gates[n] = resolve;
          reached[n]?.();
        });
        await route.continue();
      });
      await first.getByRole("button", { name: "Edit here" }).click();
      await out[0];
      // The second tab takes the page back, and the first takes it again: another hold of the same lock.
      await second.getByRole("button", { name: "Edit here" }).click();
      await first.getByText("Editing moved to another tab.").waitFor();
      await second.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await first.getByRole("button", { name: "Edit here" }).click();
      await second.getByText("Editing moved to another tab.").waitFor();
      // The first take-up's read answers while the newer one's waits: the first take-up's hold ended for good.
      gates[0]?.();
      await out[1];
      await sleep(500);
      assert.equal(await editorOf(first).getAttribute("contenteditable"), "false", "nothing edits before the newer take-up's read");
      assert.equal(await first.getByRole("button", { name: "Add text", exact: true }).count(), 0);
      gates[1]?.();
      await first.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await first.unrouteAll({ behavior: "wait" });
      await editorOf(first).click();
      await first.keyboard.type("Taken back.");
      await waitFor("stored", async () => (await storedText(made.id)).text.includes("Taken back.") || null);
    } finally {
      await context.close();
    }
  });

  test("a tab whose Edit here waits across a sign-out the server refused, which publishes the account again under a new mark, takes nothing up under the new mark and lets the page go (M3D-SEC-12)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Handed on");
    const context = await newContext(LAPTOP, dm);
    try {
      // A tab on the campaign's home sends a copy kept for the page, holding the page's lock while its read waits.
      const sender = await openPage(context, `/c/${campaign.id}`);
      await adopted(sender);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      let reads = 0;
      await sender.route(`**/api/campaigns/${campaign.id}/pages/${made.id}`, async (route) => {
        if (route.request().method() !== "GET" || ++reads > 1) return route.continue();
        reached();
        await held;
        await route.continue();
      });
      await seedCopy(sender, made.id, campaign.id, { props: { title: "Kept" } });
      await sender.evaluate(() => {
        const w = globalThis as unknown as { dispatchEvent(e: unknown): boolean; Event: new (type: string) => unknown };
        w.dispatchEvent(new w.Event("online"));
      });
      await out;
      // The page opens in another tab, which asks for it: the sender answers, and lets go once its read is answered.
      const asker = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await asker.getByText("This page is open for editing in another tab.").waitFor();
      await asker.getByRole("button", { name: "Edit here" }).click();
      // Meanwhile the asking tab signs out, and the server refuses: the same account comes back under a new mark.
      const before = await asker.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
      await asker.route("**/api/session", (route) => (route.request().method() === "DELETE" ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal"}' }) : route.continue()));
      await asker.getByRole("button", { name: "Account: Bree" }).click();
      await asker.getByRole("button", { name: "Sign out" }).click();
      await asker.getByRole("button", { name: "Sign out anyway" }).click();
      await waitFor("a new mark", async () => {
        const now = await asker.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
        return (now !== null && now !== before) || null;
      });
      // The sender's read answers and it lets the page go: the asking tab gets it, under a fence taken before it asked.
      release();
      await asker.getByText("This tab's sign-in changed before editing could start here.").waitFor();
      await layoutOk(asker, LAPTOP, "take-up-dropped");
      assert.equal(await editorOf(asker).getAttribute("contenteditable"), "false", "the waiting take-up does not edit");
      assert.equal((await kept(asker)).records, 0, "nothing was taken up under the new mark");
      // Edit here again starts a take-up of its own, under the new mark.
      await asker.getByRole("button", { name: "Edit here" }).click();
      await asker.getByRole("button", { name: "Add text", exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("an editor opening while this tab's own send holds the page waits for it, and across a sign-out the server refused meanwhile takes nothing up under the new mark (M3D-SEC-12, M3D-OWNER-2)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Opened late");
    const context = await newContext(LAPTOP, dm);
    try {
      // This tab sends a copy kept for the page, holding the page's lock while its read waits.
      const page = await openPage(context, `/c/${campaign.id}`);
      await adopted(page);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      let reads = 0;
      await page.route(`**/api/campaigns/${campaign.id}/pages/${made.id}`, async (route) => {
        if (route.request().method() !== "GET" || ++reads > 1) return route.continue();
        reached();
        await held;
        await route.continue();
      });
      await seedCopy(page, made.id, campaign.id, { props: { title: "Kept" } });
      await page.evaluate(() => {
        const w = globalThis as unknown as { dispatchEvent(e: unknown): boolean; Event: new (type: string) => unknown };
        w.dispatchEvent(new w.Event("online"));
      });
      await out;
      // The page opens in this same tab: its editor waits for the send rather than meeting it as another tab.
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("textbox", { name: "Page text" }).waitFor();
      assert.equal(await page.getByText("This page is open for editing in another tab.").count(), 0);
      // Meanwhile a sign-out here that the server refuses publishes the account again under a new mark.
      const before = await page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
      await page.route("**/api/session", (route) => (route.request().method() === "DELETE" ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal"}' }) : route.continue()));
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
      // The menu asks first only once it has heard of the seeded copy, which this tab wrote straight to storage.
      await waitFor("a new mark", async () => {
        const asks = page.getByRole("button", { name: "Sign out anyway" });
        if (await asks.isVisible()) await asks.click();
        const now = await page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
        return (now !== null && now !== before) || null;
      });
      // The send lets go: the editor gets the page under a fence taken before it asked, and takes nothing up.
      release();
      await page.getByText("This tab's sign-in changed before editing could start here.").waitFor();
      assert.equal(await editorOf(page).getAttribute("contenteditable"), "false");
      assert.equal((await kept(page)).records, 0, "nothing was taken up under the new mark");
      await page.getByRole("button", { name: "Edit here" }).click();
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("while this tab's own send holds a copy with a list of Other names, the page's names show it read only and say why, then open with the list as stored once it is sent (D-261202-42)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}`);
      await adopted(page);
      // The send's read of the page waits, while it holds the page's lock.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      let reads = 0;
      await page.route(`**/api/campaigns/${campaign.id}/pages/${made.id}`, async (route) => {
        if (route.request().method() !== "GET" || ++reads > 1) return route.continue();
        reached();
        await held;
        await route.continue();
      });
      await seedCopy(page, made.id, campaign.id, { props: { otherNames: ["Old"] } });
      await page.evaluate(() => {
        const w = globalThis as unknown as { dispatchEvent(e: unknown): boolean; Event: new (type: string) => unknown };
        w.dispatchEvent(new w.Event("online"));
      });
      await out;
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      const panel = await detailsOf(page);
      await panel.getByText("This device has earlier changes to these names waiting to save. You can change them once they're saved.").waitFor();
      await panel.getByText("Old", { exact: true }).waitFor();
      assert.equal(await panel.getByRole("button", { name: "Add a name" }).count(), 0, "no name can be added meanwhile");
      assert.equal(await panel.getByRole("button", { name: "Remove Old" }).count(), 0, "nor removed");
      await layoutOk(page, LAPTOP, "names-wait");
      // The send stores the list and lets the copy go: the names open, read again as stored.
      release();
      await panel.getByRole("button", { name: "Add a name" }).waitFor();
      assert.equal(await panel.getByText("waiting to save").count(), 0);
      await panel.getByText("Old", { exact: true }).waitFor();
      await panel.getByRole("button", { name: "Add a name" }).click();
      await panel.getByRole("textbox", { name: "Other name" }).fill("Ash");
      await panel.getByRole("textbox", { name: "Other name" }).press("Enter");
      await waitFor("both names stored", async () => {
        const stored = await storedField(made.id, "other_names");
        return JSON.stringify(stored) === JSON.stringify(["Old", "Ash"]) || null;
      });
    } finally {
      await context.close();
    }
  });

  test("a name typed as the names lock for another tab's list stays typed with words, waits in this tab when the page is left, and is stored once when the page opens again (D-261202-43)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const context = await newContext(LAPTOP, dm);
    try {
      // Another tab holds the page, and this one shows it read only, its names free.
      const other = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await other.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByText("This page is open for editing in another tab.").waitFor();
      const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${made.id}/properties`;
      const mine: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url() === properties && (r.postData() ?? "").includes("otherNames")) mine.push(r.postData() ?? "");
      });
      const panel = await detailsOf(page);
      await panel.getByRole("button", { name: "Add a name" }).click();
      await panel.getByRole("textbox", { name: "Other name" }).fill("Ash");
      // The other tab adds Old, whose save waits, and its copy holds its list meanwhile: this tab's names lock.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await other.route(properties, async (route) => {
        await held;
        await route.continue();
      });
      const theirs = await detailsOf(other);
      await theirs.getByRole("button", { name: "Add a name" }).click();
      await theirs.getByRole("textbox", { name: "Other name" }).fill("Old");
      await theirs.getByRole("textbox", { name: "Other name" }).press("Enter");
      await panel.getByText("Ash isn't saved yet. It's added once these names can be changed.").waitFor();
      await panel.getByText("This device has earlier changes to these names waiting to save. You can change them once they're saved.").waitFor();
      assert.equal(await panel.getByRole("textbox", { name: "Other name" }).inputValue(), "Ash");
      assert.equal(await panel.getByRole("textbox", { name: "Other name" }).getAttribute("readonly"), "");
      await layoutOk(page, LAPTOP, "name-held");
      // This tab leaves the page with the name still typed, and nothing of it goes.
      await goWithin(page, `/c/${campaign.id}`);
      await page.getByRole("heading", { level: 1, name: "Lanterns of Vel" }).waitFor();
      release();
      await waitFor("Old stored", async () => JSON.stringify(await storedField(made.id, "other_names")) === JSON.stringify(["Old"]) || null);
      assert.deepEqual(mine, [], "nothing of Ash went while the page was closed");
      // Opened again in this tab, the page types it again, and adds it on the list as stored.
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      await waitFor("Old and Ash stored", async () => JSON.stringify(await storedField(made.id, "other_names")) === JSON.stringify(["Old", "Ash"]) || null);
      await panel.getByText("Ash", { exact: true }).waitFor();
      await page.waitForTimeout(500);
      assert.equal(mine.length, 1, "Ash once");
      await other.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  });

  test("a name held in a tab that adopted no epoch goes when another tab's sign-out takes the stored epoch away, though the server refuses it, and is never stored (M4-HELD-CROSS-TAB)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const context = await newContext(LAPTOP, null);
    try {
      // This tab signs in, and its binding request fails once, so it adopts no epoch and keeps no copies.
      const page = await openPage(context, "/signin");
      let bindings = 0;
      await page.route("**/api/account", (route) => (route.request().method() === "GET" && ++bindings === 1 ? route.abort() : route.fallback()));
      await signInHere(page, dm);
      await waitFor("the failed binding", () => bindings > 0 || null);
      assert.equal((await kept(page)).epoch, false, "this tab adopted nothing");
      // Another tab opens the page under the same session, adopts the epoch, and holds the page.
      const other = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await other.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await adopted(other);
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByText("This page is open for editing in another tab.").waitFor();
      const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${made.id}/properties`;
      const mine: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url() === properties && (r.postData() ?? "").includes("otherNames")) mine.push(r.postData() ?? "");
      });
      const panel = await detailsOf(page);
      await panel.getByRole("button", { name: "Add a name" }).click();
      await panel.getByRole("textbox", { name: "Other name" }).fill("Ash");
      // The other tab adds Old, whose save waits, and its copy holds its list meanwhile: this tab's names lock over Ash.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await other.route(properties, async (route) => {
        await held;
        await route.continue();
      });
      const theirs = await detailsOf(other);
      await theirs.getByRole("button", { name: "Add a name" }).click();
      await theirs.getByRole("textbox", { name: "Other name" }).fill("Old");
      await theirs.getByRole("textbox", { name: "Other name" }).press("Enter");
      await panel.getByText("Ash isn't saved yet. It's added once these names can be changed.").waitFor();
      // The other tab signs out, which deletes its copy and so opens these names, and the server refuses.
      const epochOf = (tab: Page) => tab.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
      const before = await epochOf(other);
      assert.notEqual(before, null);
      await other.route("**/api/session", (route) => (route.request().method() === "DELETE" ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal"}' }) : route.continue()));
      await other.getByRole("button", { name: "Account: Bree" }).click();
      await other.getByRole("button", { name: "Sign out" }).click();
      await other.getByRole("button", { name: "Sign out anyway" }).click();
      await waitFor("the same account under a new mark", async () => {
        const now = await epochOf(other);
        return (now !== null && now !== before) || null;
      });
      // This tab heard the stored epoch go, as a tab that held it does: the name went with it, so the names opening
      // with the copy gone add nothing, and the tab shows Sign in.
      release();
      await other.unrouteAll({ behavior: "wait" });
      await sleep(1_500);
      assert.deepEqual(mine, [], "nothing of Ash went");
      assert.equal(JSON.stringify((await storedField(made.id, "other_names")) ?? []).includes("Ash"), false);
      assert.equal(new URL(page.url()).pathname, "/signin");
    } finally {
      await context.close();
    }
  });

  for (const what of ["page", "campaign"] as const) {
    test(`a ${what} read answered 404 after a sign-out the server refused, which publishes the account again under a new mark, deletes none of the copies kept since (M3D-ASTRA-18)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Saltmere");
      const context = await newContext(LAPTOP, dm);
      try {
        // The screen's first read of the page, or of the campaign, waits, then answers 404.
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let reached = () => {};
        const out = new Promise<void>((resolve) => (reached = resolve));
        let reads = 0;
        await context.route(what === "page" ? `**/api/campaigns/${campaign.id}/pages/${made.id}` : `**/api/campaigns/${campaign.id}`, async (route) => {
          if (route.request().method() !== "GET" || ++reads > 1) return route.continue();
          reached();
          await held;
          await route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not_found"}' });
        });
        const page = await openPage(context, what === "page" ? `/c/${campaign.id}/pages/${made.id}` : `/c/${campaign.id}`);
        await out;
        await adopted(page);
        const before = await page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
        // Sign out fails on the server: the session stays, and the tab adopts it again under a new mark.
        await context.route("**/api/session", (route) => (route.request().method() === "DELETE" ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal"}' }) : route.continue()));
        await page.getByRole("button", { name: "Account: Bree" }).click();
        await page.getByRole("button", { name: "Sign out" }).click();
        await waitFor("a new mark", async () => {
          const now = await page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch"));
          return (now !== null && now !== before) || null;
        });
        await seedCopy(page, made.id, campaign.id, { props: { title: "Kept since" }, stuck: "conflict" });
        release();
        // The screen says it is gone, and a page not that it deleted unsaved changes, since it deleted none.
        await page.getByText(what === "page" ? "This page isn't available. It may have been deleted." : "This campaign isn't available to you. A DM may have removed you, or deleted it.").waitFor();
        await sleep(500);
        assert.equal(await copyHolds(page, "Kept since"), true, "the copy kept under the new mark stays");
      } finally {
        await context.close();
      }
    });
  }

  test("a refused clear, and a refused removal of an Other name, kept apart say so with Discard, and no text to copy (M3D-ASTRA-20, M3D-R4-OPUS-4)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "character", "Corin Ash");
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}`);
      await adopted(page);
      await seedCopy(page, made.id, campaign.id, {
        kept: [
          { key: "class", label: "Class and level", value: null, why: "This campaign has used all the room its DM has." },
          { key: "other_names_removed_1", label: "Other names", value: null, removed: "Ash", why: "This campaign has used all the room its DM has." },
        ],
      });
      await goWithin(page, `/c/${campaign.id}/pages/${made.id}`);
      const line = page.getByText("Clearing Class and level wasn't saved. This campaign has used all the room its DM has. It's kept on this device until you discard it.");
      await line.waitFor();
      // A removed Other name kept apart says which, with Discard alone too (M3D-R4-OPUS-4).
      const removed = page.getByText("Removing Ash from Other names wasn't saved. This campaign has used all the room its DM has. It's kept on this device until you discard it.");
      await removed.waitFor();
      assert.equal(await page.locator("div", { has: removed }).last().getByRole("button", { name: "Copy my text" }).count(), 0);
      await layoutOk(page, LAPTOP, "cleared-kept");
      const actions = page.locator("div", { has: line }).last();
      assert.equal(await actions.getByRole("button", { name: "Copy my text" }).count(), 0);
      await actions.getByRole("button", { name: "Discard", exact: true }).click();
      await page.getByRole("group", { name: "Discard this change to Class and level? This can't be undone." }).getByRole("button", { name: "Discard", exact: true }).click();
      await line.waitFor({ state: "detached" });
    } finally {
      await context.close();
    }
  });

  test("no page logged an error or a warning beyond the browser's own lines for refused requests", () => {
    assert.ok(consoles.length > 10, "the suite watched its pages");
    for (const watch of consoles) {
      assert.deepEqual(
        watch.errors.filter((e) => !e.includes("Failed to load resource")),
        [],
      );
      assert.deepEqual(watch.warnings, []);
    }
  });
});
