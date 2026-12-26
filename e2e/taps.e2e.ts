import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Route } from "playwright-core";
import sharp from "sharp";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { asShown } from "../server/fixtures/asShown.ts";
import { admin, clearLoopbackLimits, makeInvite, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { addMember, askedOf, detailsOf, invitePanel, newCampaign, newInvite, REVOKE, roleButton } from "./campaigns.ts";
import { DOUBLE_TAP_PX } from "../client/lib/doubleTap.ts";
import { valueWords } from "../client/lib/valueWords.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, homeStep, hurried, launchChrome, openLine, pastDoubleTap, sleep, spotOf, standsAt, startServer, waitFor, type Server } from "./harness.ts";
import { doubleLetters } from "./layout.ts";
import { lookFromAnotherTab } from "./lookScreens.ts";

/**
 * Nothing moves under a finger (docs/design/ux-pass.md, section 5): a
 * second tap where the first one landed never reaches what an answer or a
 * step moved there. Each test aims both taps before the first, as a finger
 * does, and reads what the server was asked for. The audience picker's own
 * are in `sharing.e2e.ts`, and **Share again**'s in `whoKnows.e2e.ts`.
 */

type Size = { width: number; height: number; phone: boolean };
const SMALL: Size = { width: 320, height: 640, phone: true };
const PHONE: Size = { width: 390, height: 844, phone: true };
const TABLET: Size = { width: 768, height: 1024, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };

let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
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

/** A page, and every change it asks the server for, as "POST /restore". */
async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page; asked: string[] }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  const asked: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.url().includes("/api/")) asked.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return { context, page, asked };
}

/** What Chrome logs for the reads that a test here cut off, each with its own address. */
const cutOffLines = new Set<string>();

function cutOff(route: Route): Promise<void> {
  cutOffLines.add(`Failed to load resource: net::ERR_FAILED (${route.request().url()})`);
  return route.abort();
}

async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

async function pressSpot(page: Page, size: Size, spot: { x: number; y: number }): Promise<void> {
  if (size.phone) await page.touchscreen.tap(spot.x, spot.y);
  else await page.mouse.click(spot.x, spot.y);
}

async function api(account: TestAccount, method: string, path: string, body?: unknown): Promise<Response> {
  const me = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  const { sessionId } = (await me.json()) as { sessionId: string };
  const res = await fetch(`${server.origin}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: sessionId },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res;
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  return ((await (await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title })).json()) as { page: PageAnswer }).page;
}

type Node = { type: string; attrs?: Record<string, unknown>; content?: Node[]; text?: string; marks?: Array<{ type: string; attrs?: Record<string, unknown> }> };
const words = (text: string, href?: string): Node => ({ type: "paragraph", content: [{ type: "text", text, ...(href === undefined ? {} : { marks: [{ type: "link", attrs: { href } }] }) }] });

type Behind = { behind: number; document: { addEventListener(type: string, run: (e: { target: { closest(name: string): unknown } }) => void, capture: boolean): void } };

/** Counts the clicks that reach the page outside any sheet from here on. */
async function countBehind(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const win = globalThis as unknown as Behind;
    win.behind = 0;
    win.document.addEventListener("click", (e) => void (e.target.closest("dialog") === null && win.behind++), true);
  });
  return () => page.evaluate(() => (globalThis as unknown as Behind).behind);
}

/** Opens a sheet with two taps on one spot, which leave it open. */
async function opensOnce(page: Page, size: Size, button: Locator, sheet: Locator): Promise<void> {
  const spot = await spotOf(button);
  await holdClock(page);
  await pressSpot(page, size, spot);
  await sheet.waitFor();
  await pressSpot(page, size, spot);
  await sleep(200);
  assert.equal(await sheet.isVisible(), true, "the sheet stays open");
  await pastDoubleTap(page);
}

/** Closes a sheet, which may slide out first, with two taps on one spot. The page behind takes a tap there only once a double tap is over. */
async function closesAlone(page: Page, size: Size, sheet: Locator, button: Locator, slides = 0): Promise<void> {
  const spot = await spotOf(button);
  const behind = await countBehind(page);
  await holdClock(page);
  await pressSpot(page, size, spot);
  if (slides > 0) await page.clock.runFor(slides);
  await sheet.waitFor({ state: "hidden" });
  await pressSpot(page, size, spot);
  await sleep(200);
  assert.equal(await behind(), 0);
  await pastDoubleTap(page);
  await pressSpot(page, size, spot);
  await waitFor("a tap on the page", async () => (await behind()) === 1 || null);
}

/** A DM with a campaign of their own. */
async function table(): Promise<{ dm: TestAccount; id: string }> {
  // This suite makes more accounts than an hour allows one address.
  await clearLoopbackLimits();
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  return { dm, id: (await newCampaign(server, dm, "Lanterns of Vel")).id };
}

/** What an invite's **Revoke** turns into on its own spot, once a press on it counts. */

describe("the trash", () => {
  /** Four pages in the trash, the last one deleted first in the list. */
  async function trashed() {
    const w = await table();
    for (const title of ["Heron Tower", "The Docks", "Old Mill", "Ledger"]) {
      const made = await newPage(w.dm, w.id, "lore", title);
      await api(w.dm, "DELETE", `/api/campaigns/${w.id}/pages/${made.id}`);
    }
    return w;
  }

  test("a double tap on the second row's Delete now, while the first row's step is open, deletes nothing for good, on a phone", async () => {
    const w = await trashed();
    const { context, page, asked } = await open(PHONE, `/c/${w.id}/trash`, w.dm);
    try {
      const deletes = page.getByRole("button", { name: "Delete now", exact: true });
      await press(PHONE, deletes.first());
      await page.getByRole("button", { name: "Delete for good", exact: true }).waitFor();
      const spot = await spotOf(deletes.nth(1));
      await holdClock(page);
      await pressSpot(page, PHONE, spot);
      const good = page.locator("main").getByRole("listitem").nth(1).getByRole("button", { name: "Delete for good", exact: true });
      await good.waitFor();
      await pressSpot(page, PHONE, spot);
      await sleep(300);
      assert.deepEqual(asked, []);
      await pastDoubleTap(page);
      await good.click({ trial: true });
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pages where campaign_id = $1 and trashed_at is not null", [w.id]);
      assert.equal(rows[0]!.n, 4);
    } finally {
      await context.close();
    }
  });

  test("a double tap on Restore gives back that page alone, never the next one, on a wide window", async () => {
    const w = await trashed();
    const { context, page, asked } = await open(LAPTOP, `/c/${w.id}/trash`, w.dm);
    try {
      const restores = page.getByRole("button", { name: "Restore", exact: true });
      // The first one brings the line over the rows, so the next goes with no line to make up for its row.
      await press(LAPTOP, restores.first());
      await waitFor("three rows", async () => (await restores.count()) === 3 || null);
      const spot = await spotOf(restores.first());
      await holdClock(page);
      await pressSpot(page, LAPTOP, spot);
      await waitFor("two rows", async () => (await restores.count()) === 2 || null);
      await pressSpot(page, LAPTOP, spot);
      await sleep(300);
      assert.equal(asked.length, 2, asked.join());
      assert.equal(await restores.count(), 2);
    } finally {
      await context.close();
    }
  });
});

describe("Members", () => {
  test("a double tap on the second held seat's Delete now, while the first one's step is open, frees no seat, on a phone", async () => {
    const w = await table();
    for (const displayName of ["Bree", "Corin", "Dana"]) {
      const player = await signedUpAccount(server, { displayName });
      await addMember(w.id, player.email, "player");
      // Only a page of their own holds the seat of one who leaves.
      await newPage(player, w.id, "lore", `${displayName}'s diary`);
      await api(player, "POST", `/api/campaigns/${w.id}/leave`, {});
    }
    const { context, page, asked } = await open(PHONE, `/c/${w.id}/members`, w.dm);
    try {
      const frees = page.getByRole("button", { name: "Delete now", exact: true });
      await press(PHONE, frees.first());
      await page.getByRole("button", { name: "Delete for good", exact: true }).waitFor();
      const spot = await spotOf(frees.nth(1));
      const step = page.getByText(/^Delete anything .* kept private here\? /);
      const first = await step.textContent();
      await holdClock(page);
      await pressSpot(page, PHONE, spot);
      await waitFor("the second seat's step", async () => (await step.textContent()) !== first || null);
      await pressSpot(page, PHONE, spot);
      await sleep(300);
      assert.deepEqual(asked, []);
    } finally {
      await context.close();
    }
  });
});

describe("a member's list of roles", () => {
  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on a role picks none, and one on Remove from campaign removes nobody, at ${size.width} px`, async () => {
      const w = await table();
      for (const displayName of ["Bree", "Corin", "Dana"]) await addMember(w.id, (await signedUpAccount(server, { displayName })).email, "player");
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        const list = page.getByRole("region", { name: "Members", exact: true });
        const roles = list.getByRole("group", { name: "Role of Bree", exact: true });
        const step = list.getByRole("group").filter({ hasText: "Remove Bree?" });
        const spot = await spotOf(roleButton(list, "Bree"));
        await holdClock(page);
        await pressSpot(page, size, spot);
        await roles.waitFor();
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.equal(await list.getByRole("button", { name: "Make DM", exact: true }).count(), 0);
        await pastDoubleTap(page);
        if (await roles.count() === 0) await pressSpot(page, size, spot);
        await roles.waitFor();
        await pastDoubleTap(page);
        // The role somebody has already changes nothing and moves nothing, so the next member's own list lies right behind it.
        const [has, behind] = [(await roles.getByRole("button", { name: /^Player/ }).boundingBox())!, (await roleButton(list, "Corin").boundingBox())!];
        const [top, bottom] = [Math.max(has.y, behind.y), Math.min(has.y + has.height, behind.y + behind.height)];
        assert.ok(bottom - top > 4, "the next member's button lies behind the line");
        const both = { x: behind.x + behind.width / 2, y: (top + bottom) / 2 };
        await pressSpot(page, size, both);
        await roles.waitFor({ state: "detached" });
        await pressSpot(page, size, both);
        await sleep(300);
        assert.equal(await list.getByRole("group", { name: /^Role of / }).count(), 0, "the second tap opens nobody's list");
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(roleButton(list, "Bree")));
        await roles.waitFor();
        await pastDoubleTap(page);
        const remove = await spotOf(roles.getByRole("button", { name: "Remove from campaign", exact: true }));
        // Scrolled into view, the list has moved, and takes no tap for that moment either.
        await pastDoubleTap(page);
        await pressSpot(page, size, remove);
        await step.waitFor();
        await pressSpot(page, size, remove);
        await sleep(300);
        assert.equal(await step.count(), 1, "what lay behind the list takes no tap yet");
        assert.deepEqual(asked, []);
      } finally {
        await context.close();
      }
    });
  }
});

describe("invites", () => {
  const live = (page: Page) => page.getByRole("region", { name: "Invites that still work" });

  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on New code makes one code and leaves it working, at ${size.width} px`, async () => {
      const w = await table();
      const { invite } = await newInvite(server, w.dm, w.id);
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        const spot = await spotOf(live(page).getByRole("button", { name: "New code", exact: true }));
        const line = live(page).getByText(/, shown only once$/);
        await holdClock(page);
        await pressSpot(page, size, spot);
        // The button copies the code now, where it made one.
        await live(page).getByRole("button", { name: "Copy code", exact: true }).waitFor();
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.equal(await line.count(), 1, "the second tap copies nothing");
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await live(page).getByText(/, (copied|not copied, so write it down)$/).waitFor();
        assert.deepEqual(asked, [`POST /api/campaigns/${w.id}/invites/${invite.id}/code`]);
      } finally {
        await context.close();
      }
    });

    test(`a new code in one invite's row holds back no press in another's, at ${size.width} px`, async () => {
      const w = await table();
      for (let i = 0; i < 2; i++) await newInvite(server, w.dm, w.id);
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        const buttons = live(page).getByRole("button", { name: "New code", exact: true });
        const lines = live(page).getByText(/, shown only once$/);
        await buttons.nth(1).waitFor();
        await holdClock(page);
        await pressSpot(page, size, await spotOf(buttons.nth(0)));
        await lines.first().waitFor();
        // At once by the clock held, however long the phone takes to scroll to it.
        await pressSpot(page, size, await spotOf(buttons.nth(0)));
        await waitFor("the other invite's code", async () => (await lines.count()) === 2 || null);
        assert.equal(asked.length, 2, asked.join());
      } finally {
        await context.close();
      }
    });

    test(`a double tap on Revoke ends that invite and never the next one, at ${size.width} px`, async () => {
      const w = await table();
      // Enough that the page still fills the window with fewer, so the next row comes under the finger.
      for (let i = 0; i < 8; i++) await newInvite(server, w.dm, w.id);
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        const revokes = live(page).getByRole("button", { name: /^Revoke/ });
        const spot = await spotOf(revokes.first());
        const tall = (await live(page).boundingBox())!.height;
        await holdClock(page);
        // It asks on its own spot, and the tap that answers is the one a second tap follows.
        await pressSpot(page, size, spot);
        await askedOf(page).waitFor();
        // Its words are wider than the bin. Beside the invite's own words they lie over New code, which goes from sight, and on a phone clear of it.
        assert.equal(await live(page).getByRole("button", { name: "New code", exact: true }).count(), size.phone ? 8 : 7);
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await live(page).getByText("Revoked", { exact: true }).waitFor();
        // The row stays, so nothing comes under the finger, however late the next tap.
        for (const _ of [1, 2]) {
          await pressSpot(page, size, spot);
          await sleep(300);
          await pastDoubleTap(page);
        }
        assert.equal(asked.length, 1, asked.join());
        assert.equal(await askedOf(page).count(), 0);
        assert.equal(await revokes.count(), 7);
        assert.equal((await live(page).boundingBox())!.height, tall);
      } finally {
        await context.close();
      }
    });

    test(`revoking the invite that the panel shows, whose link goes with it, holds back a press on the rows that come up, at ${size.width} px`, async () => {
      const w = await table();
      for (let i = 0; i < 8; i++) await newInvite(server, w.dm, w.id);
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        const panel = await invitePanel(page);
        await press(size, panel.getByRole("button", { name: "Make invite", exact: true }));
        await panel.getByLabel("Invite link", { exact: true }).waitFor();
        const revokes = live(page).getByRole("button", { name: /^Revoke/ });
        await waitFor("nine invites", async () => (await revokes.count()) === 9 || null);
        // Chrome scrolls to keep the rows where they are, and then holds back nothing. Safari lets them come up.
        await page.evaluate(() => {
          for (const el of (globalThis as unknown as { document: { querySelectorAll(all: string): Iterable<{ style: { overflowAnchor: string } }> } }).document.querySelectorAll("*")) el.style.overflowAnchor = "none";
        });
        // At the window's foot, so its row is still in the window once it came up. The browser would bring its word, which
        // takes the focus, back from past the top, and every row with it.
        await revokes.first().evaluate((bin) => (bin as unknown as { scrollIntoView(to: { block: string }): void }).scrollIntoView({ block: "end" }));
        const spot = await spotOf(revokes.first());
        await holdClock(page);
        await pressSpot(page, size, spot);
        await askedOf(page).waitFor();
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await panel.getByLabel("Invite link", { exact: true }).waitFor({ state: "detached" });
        await pressSpot(page, size, await spotOf(revokes.nth(3)));
        await sleep(300);
        assert.equal(await askedOf(page).count(), 0, "the press asks nothing");
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(revokes.nth(3)));
        await askedOf(page).waitFor();
        assert.equal(asked.length, 2, asked.join());
      } finally {
        await context.close();
      }
    });

    test(`a line that comes in over the whole list as the finger goes for Revoke ends no invite, at ${size.width} px`, async () => {
      const w = await table();
      for (let i = 0; i < 3; i++) await newInvite(server, w.dm, w.id);
      // Tall enough that nothing scrolls, since the browser scrolls a page further down to keep its rows still.
      const { context, page, asked } = await open({ ...size, height: 1000 }, `/c/${w.id}/members`, w.dm);
      try {
        const list = live(page).getByRole("list");
        const revoke = live(page).getByRole("button", { name: REVOKE }).first();
        await (await invitePanel(page)).getByLabel("How many people", { exact: true }).fill("0");
        await spotOf(revoke);
        const before = (await list.boundingBox())!;
        await holdClock(page);
        // The refusal of the form above, pressed by its own click so nothing scrolls.
        await page.getByRole("button", { name: "Make invite", exact: true }).evaluate((button: { click(): void }) => button.click());
        await waitFor("the list pushed down", async () => (await list.boundingBox())!.y > before.y + 1 || null);
        assert.equal((await list.boundingBox())!.height, before.height);
        await pressSpot(page, size, await spotOf(revoke));
        await sleep(300);
        assert.equal(await askedOf(page).count(), 0, "the press asks nothing");
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(revoke));
        await askedOf(page).waitFor();
        assert.deepEqual(asked, []);
      } finally {
        await context.close();
      }
    });

    test(`a double tap on Make invite makes one invite, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        const spot = await spotOf((await invitePanel(page)).getByRole("button", { name: "Make invite", exact: true }));
        await holdClock(page);
        await pressSpot(page, size, spot);
        await page.getByRole("button", { name: "Copy link", exact: true }).waitFor();
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.deepEqual(asked, [`POST /api/campaigns/${w.id}/invites`]);
        // Nothing above the button moved, so the next invite's role counts at once.
        const viewer = page.getByRole("radio", { name: "Viewer", exact: true });
        await pressSpot(page, size, await spotOf(viewer));
        await waitFor("Viewer chosen", async () => (await viewer.isChecked()) || null);
      } finally {
        await context.close();
      }
    });
  }

  // Not on a wide window, where the index stands beside the page and the browser never scrolls along with a change above.
  for (const size of [SMALL, PHONE]) {
    test(`what comes in above the list while the page stands scrolled holds back a press there only where it moved the list, at ${size.width} px`, async () => {
      const w = await table();
      for (let i = 0; i < 6; i++) await newInvite(server, w.dm, w.id);
      const { context, page, asked } = await open({ ...size, height: 480 }, `/c/${w.id}/members`, w.dm);
      try {
        const list = live(page).getByRole("list");
        const revoke = live(page).getByRole("button", { name: REVOKE }).nth(2);
        await revoke.waitFor();
        type Box = { style: { height: string; overflowAnchor: string }; prepend(box: Box): void };
        type Win = { document: { querySelectorAll(name: string): Iterable<Box>; querySelector(name: string): Box; createElement(name: string): Box }; above: Box; scrollBy(x: number, y: number): void; addEventListener(type: string, run: () => void, options: { once: boolean }): void };
        // A box at the page's top, out of sight once the page has scrolled. Its height is what an answer above would change.
        await page.evaluate(() => {
          const win = globalThis as unknown as Win;
          win.above = win.document.createElement("div");
          win.document.querySelector("main").prepend(win.above);
        });
        const top = async () => (await list.boundingBox())!.y;
        const scroll = async (by: number) => {
          const before = await top();
          // Until the page has heard of it, which is a drawing later.
          await page.evaluate((by) => new Promise<void>((heard) => {
            const win = globalThis as unknown as Win;
            win.addEventListener("scroll", () => heard(), { once: true });
            win.scrollBy(0, by);
          }), by);
          assert.ok(Math.abs((await top()) - before + by) < 1, "the page scrolled");
        };
        const grow = (to: number, browserHides: boolean) =>
          page.evaluate(([to, browserHides]) => {
            const win = globalThis as unknown as Win;
            // On every element: the page alone leaves the browser what hangs out of the flow to hold on to, such as the words
            // that a Revoke says to a screen reader.
            for (const el of win.document.querySelectorAll("*")) el.style.overflowAnchor = browserHides ? "auto" : "none";
            win.above.style.height = `${to}px`;
          }, [to, browserHides] as const);
        await holdClock(page);
        await scroll((await revoke.boundingBox())!.y - 300);
        // A first change above, after which the guard knows where the list stands.
        await grow(20, false);

        // A change above that the browser leaves moves the list, by just as much here as the page has scrolled since.
        await pastDoubleTap(page);
        await scroll(40);
        const pushed = await top();
        await grow(60, false);
        await waitFor("the list pushed down", async () => Math.abs((await top()) - pushed - 40) < 1 || null);
        await pressSpot(page, size, await spotOf(revoke));
        await sleep(300);
        assert.equal(await askedOf(page).count(), 0, "the press asks nothing");

        // One that it scrolls along with moves nothing under the finger, though the page has scrolled since.
        await pastDoubleTap(page);
        await scroll(60);
        const still = await top();
        await grow(100, true);
        await sleep(200);
        assert.ok(Math.abs((await top()) - still) < 1, "the browser kept the list still");
        await pressSpot(page, size, await spotOf(revoke));
        await askedOf(page).waitFor();
        assert.deepEqual(asked, []);
      } finally {
        await context.close();
      }
    });
  }
});

describe("signed-in devices", () => {
  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on a device's Sign out signs that one out and never another, at ${size.width} px`, async () => {
      const account = await signedUpAccount(server, { displayName: "Bree" });
      await clearLoopbackLimits();
      for (let i = 0; i < 4; i++) await signInCookie(server, account);
      const { context, page, asked } = await open(size, "/account", account);
      try {
        const devices = page.getByRole("region", { name: "Signed-in devices" });
        await openLine(devices);
        const outs = devices.getByRole("button", { name: /^Sign out .+, last used / });
        await waitFor("four other devices", async () => (await outs.count()) === 4 || null);
        const rows = async () => Promise.all((await devices.getByRole("listitem").all()).map((row) => row.boundingBox()));
        await holdClock(page);
        for (const [which, left] of [["first", 3], ["last", 2]] as const) {
          await pastDoubleTap(page);
          const spot = await spotOf(outs[which]());
          const before = await rows();
          await pressSpot(page, size, spot);
          await waitFor(`${left} other devices`, async () => (await outs.count()) === left || null);
          await pressSpot(page, size, spot);
          await sleep(300);
          assert.equal(asked.length, 4 - left, asked.join());
          assert.equal(await outs.count(), left);
          assert.deepEqual(await rows(), before, "each row keeps its place");
        }
      } finally {
        await context.close();
      }
    });
  }
});

describe("a page", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`Change type and Delete page keep their places whatever type is chosen, at ${size.width} px`, async () => {
      const w = await table();
      const place = await newPage(w.dm, w.id, "place", "Saltmere");
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/properties`, { fields: { status: "alive", location: [{ pageId: place.id }] } });
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await press(size, page.getByRole("button", { name: "Page actions" }));
        const actions = page.getByRole("group", { name: "Page actions" });
        const type = actions.getByLabel("Change type", { exact: true });
        const places = async () => {
          const scrolled = await page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY);
          return Promise.all(["Change type", "Delete page"].map(async (name) => {
            const box = (await actions.getByRole("button", { name, exact: true }).boundingBox())!;
            return [name, box.x, box.y + scrolled];
          }));
        };
        await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
        const kinds = await type.locator("option").evaluateAll((options: Array<{ value: string }>) => options.map((o) => o.value));
        assert.ok(kinds.length > 5);
        // Another type opens the step, which then has the room of the longest one.
        await type.selectOption("lore");
        const at = await places();
        for (const kind of kinds.filter((kind) => kind !== "person")) {
          await type.selectOption(kind);
          assert.deepEqual(await places(), at, kind);
        }
        await type.selectOption("place");
        await actions.getByText("Make Mira Vell a Place? Status and Location don't belong to a Place, so they're removed.").waitFor();
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a quick press on the first line of Page actions counts, however near the press that opened it was, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const dots = page.getByRole("button", { name: "Page actions" });
        await spotOf(dots);
        const button = (await dots.boundingBox())!;
        // The dots hang a little past the end of the lines that come up under them.
        const x = button.x + button.width / 2 - 8;
        await holdClock(page);
        const first = { x, y: button.y + button.height - 2 };
        await pressSpot(page, size, first);
        const line = page.getByRole("group", { name: "Page actions" }).getByRole("button").first();
        const box = (await line.boundingBox())!;
        // Straight down from the first press, as near as the second tap of a double tap.
        const second = { x, y: box.y + box.height / 2 };
        assert.ok(x > box.x && x < box.x + box.width && second.y - first.y < DOUBLE_TAP_PX, JSON.stringify({ first, second, box }));
        await pressSpot(page, size, second);
        await waitFor("the line's answer", async () => (await line.getAttribute("aria-expanded")) === "true" || null);
      } finally {
        await context.close();
      }
    });
  }

  test("a tap on Add a cover as the players of Preview as come in above it starts no preview and opens no sheet, on a phone", async () => {
    const w = await table();
    await addMember(w.id, (await signedUpAccount(server, { displayName: "Bree" })).email, "player");
    const made = await newPage(w.dm, w.id, "person", "Mira Vell");
    const { context, page, asked } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await context.route("**/members", (route) => void held.then(() => route.continue()));
      await press(PHONE, page.getByRole("button", { name: "Page actions" }));
      const actions = page.getByRole("group", { name: "Page actions" });
      await press(PHONE, actions.getByRole("button", { name: "Preview as", exact: true }));
      const add = actions.getByRole("button", { name: "Add a cover…", exact: true });
      const spot = await spotOf(add);
      const player = actions.getByRole("button", { name: "Preview as Bree", exact: true });
      await holdClock(page);
      release();
      await player.waitFor();
      const box = (await player.boundingBox())!;
      const next = (await actions.getByRole("button", { name: /^Preview as a Viewer/ }).boundingBox())!;
      assert.ok(spot.y > box.y && spot.y < next.y + next.height, `the players come in under the finger (${JSON.stringify({ spot, box, next })})`);
      await pressSpot(page, PHONE, spot);
      await sleep(300);
      assert.equal(await page.getByRole("region", { name: "Preview" }).count(), 0);
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.deepEqual(asked, []);
      await pastDoubleTap(page);
      await pressSpot(page, PHONE, spot);
      await page.getByRole("region", { name: "Preview" }).waitFor();
    } finally {
      await context.close();
    }
  });

  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on Change type, whose first takes the line of a refusal away and brings Delete page up, sends one and deletes nothing, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      const { context, page, asked } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const held: Route[] = [];
        await context.route("**/type", (route) => (held.length === 0 ? route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: "storage_full" }) }).then(() => void held.push(route)) : void held.push(route)));
        await press(size, page.getByRole("button", { name: "Page actions" }));
        const actions = page.getByRole("group", { name: "Page actions" });
        const change = actions.getByRole("button", { name: "Change type", exact: true });
        const remove = actions.getByRole("button", { name: "Delete page", exact: true });
        const line = actions.getByText("The server is short of space, so the type isn't changed. Try again later.");
        await actions.getByLabel("Change type", { exact: true }).selectOption("lore");
        await press(size, change);
        await line.waitFor();
        await spotOf(change);
        const at = (await change.boundingBox())!;
        const spot = { x: at.x + at.width / 2, y: at.y + at.height - 1 };
        await holdClock(page);
        await pressSpot(page, size, spot);
        await line.waitFor({ state: "hidden" });
        const up = (await remove.boundingBox())!;
        assert.ok(up.y > at.y + at.height, `Delete page stays under Change type (${JSON.stringify({ spot, up })})`);
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.deepEqual(asked, Array.from({ length: 2 }, () => `POST /api/campaigns/${w.id}/pages/${made.id}/type`));
        assert.equal(new URL(page.url()).pathname, `/c/${w.id}/pages/${made.id}`);
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on Remove takes one other name, and one page out of a field, and never the next, at ${size.width} px`, async () => {
      const w = await table();
      const factions = [await newPage(w.dm, w.id, "faction", "Lamplighters"), await newPage(w.dm, w.id, "faction", "Tide Wardens"), await newPage(w.dm, w.id, "faction", "Reed Runners")];
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      const path = `/api/campaigns/${w.id}/pages/${made.id}/properties`;
      await api(w.dm, "POST", path, { otherNames: ["Harbormaster", "Old Mira", "The Heron"], otherNamesBase: [], fields: { factions: factions.map((f) => ({ pageId: f.id })) } });
      // Tall enough that nothing scrolls, since a page that gets shorter while at its foot comes down under the finger.
      const { context, page, asked } = await open({ ...size, height: 1400 }, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const panel = await detailsOf(page);
        const removes = panel.getByRole("button", { name: /^Remove / });
        // Each asks on its own spot, and the tap that answers is the one a second tap follows.
        const question = panel.getByText("Remove?", { exact: true }).filter({ visible: true });
        const off = panel.locator('button[aria-label^="Remove "][aria-disabled="true"]');
        const left = () => removes.evaluateAll((buttons: Array<{ getAttribute(name: string): string | null }>) => buttons.map((b) => b.getAttribute("aria-label")!.slice("Remove ".length)));
        await panel.getByRole("button", { name: /^Remove Harbormaster/ }).waitFor();
        const all = await left();
        assert.equal(all.length, 6);
        await holdClock(page);
        for (const gone of ["Harbormaster", "Lamplighters"]) {
          const spot = await spotOf(panel.getByRole("button", { name: new RegExp(`^Remove ${gone}`) }));
          await pastDoubleTap(page);
          asked.length = 0;
          const before = await left();
          await pressSpot(page, size, spot);
          await question.waitFor();
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          await waitFor("the next one in its place, to be pressed", async () => ((await left()).length === before.length - 1 && asked.length === 1 && (await off.count()) === 0) || null);
          await pressSpot(page, size, spot);
          await sleep(300);
          assert.equal(await question.count(), 0, "the next one does not even ask");
          assert.deepEqual(await left(), before.filter((name) => !name.startsWith(gone)));
          assert.deepEqual(asked, [`POST ${path}`]);
          // The same tap a moment later is one of its own, which shows that the next one was there.
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          await question.waitFor();
        }
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a double tap on a page picked for a field picks it alone and reaches nothing that comes up as the list shuts, at ${size.width} px`, async () => {
      const w = await table();
      const [docks] = [await newPage(w.dm, w.id, "place", "The Docks"), await newPage(w.dm, w.id, "place", "Saltmere")];
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/properties`, { fields: { location: [{ pageId: docks.id }] } });
      const { context, page } = await open({ ...size, height: 1400 }, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const panel = await detailsOf(page);
        await press(size, panel.getByRole("button", { name: "Change Location", exact: true }));
        const list = panel.getByRole("listbox", { name: "Location" });
        const spot = await spotOf(list.getByRole("option", { name: /Saltmere/ }));
        const reached = await countBehind(page);
        await holdClock(page);
        await pressSpot(page, size, spot);
        await panel.getByRole("link", { name: "Saltmere", exact: true }).waitFor();
        await list.waitFor({ state: "detached" });
        await pressSpot(page, size, spot);
        await sleep(200);
        assert.equal(await reached(), 1, "the first tap alone");
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await waitFor("a tap that counts", async () => (await reached()) === 2 || null);
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a double tap on Change opens a field's list and leaves it open, though what shuts it stands under the second tap, at ${size.width} px`, async () => {
      const w = await table();
      const docks = await newPage(w.dm, w.id, "place", "The Docks");
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/properties`, { fields: { location: [{ pageId: docks.id }] } });
      const { context, page } = await open({ ...size, height: 1400 }, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const panel = await detailsOf(page);
        const change = panel.getByRole("button", { name: "Change Location", exact: true });
        const { y } = await spotOf(change);
        const box = (await change.boundingBox())!;
        const spot = { x: box.x + box.width - 12, y };
        await holdClock(page);
        await pressSpot(page, size, spot);
        // The names wait for the held clock, so the field alone tells that the list is open.
        const field = panel.getByRole("combobox", { name: "Location" });
        await field.waitFor();
        await pressSpot(page, size, spot);
        await sleep(200);
        assert.equal(await field.isVisible(), true);
        const focused = () => field.evaluate((el) => (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } } }).document.activeElement === (el as unknown) || (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } } }).document.activeElement.getAttribute("aria-label"));
        assert.equal(await focused(), true, "what is typed next goes on searching");
        await page.keyboard.press("Tab");
        assert.equal(await focused(), "Close the list for Location", "the keyboard still reaches it");
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await field.waitFor({ state: "detached" });
      } finally {
        await context.close();
      }
    });

    test(`a tap where None comes up as fewer pages are found leaves the field as it is, at ${size.width} px`, async () => {
      const w = await table();
      const [docks] = [await newPage(w.dm, w.id, "place", "The Docks"), await newPage(w.dm, w.id, "place", "Saltmere"), await newPage(w.dm, w.id, "place", "The Reeds"), await newPage(w.dm, w.id, "place", "Old Mill")];
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/properties`, { fields: { location: [{ pageId: docks.id }] } });
      const { context, page, asked } = await open({ ...size, height: 1400 }, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const panel = await detailsOf(page);
        await press(size, panel.getByRole("button", { name: "Change Location", exact: true }));
        const options = panel.getByRole("listbox", { name: "Location" }).getByRole("option");
        await options.nth(3).waitFor();
        const none = panel.getByRole("button", { name: "None, which empties Location", exact: true });
        const was = await spotOf(none);
        let answer = (): void => undefined;
        await page.route("**/pages/match", async (one) => {
          await new Promise<void>((resolve) => (answer = resolve));
          await one.continue();
        });
        const looked = page.waitForRequest("**/pages/match");
        await panel.getByRole("combobox").fill("Saltmere");
        await looked;
        await holdClock(page);
        answer();
        await options.nth(2).waitFor({ state: "detached" });
        const spot = await spotOf(none);
        assert.ok(spot.y < was.y, "None came up");
        const sent = () => asked.filter((r) => r.endsWith("/properties")).length;
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.equal(sent(), 0);
        assert.equal(await none.isVisible(), true);
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await waitFor("a tap that counts", () => sent() === 1 || null);
      } finally {
        await context.close();
      }
    });
  }

  test("a double tap on a picture chooses it, moves no point and saves no cover, on a phone", async () => {
    const w = await table();
    const made = await newPage(w.dm, w.id, "person", "Mira Vell");
    const png = await sharp({ create: { width: 640, height: 480, channels: 3, background: "#336699" } }).png().toBuffer();
    const { sessionId } = (await (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${w.dm.cookie}` } })).json()) as { sessionId: string };
    const uploaded = await fetch(`${server.origin}/api/campaigns/${w.id}/pages/${made.id}/images`, {
      method: "POST",
      headers: { "content-type": "image/png", origin: server.origin, "sec-fetch-site": "same-origin", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: sessionId },
      body: new Uint8Array(png),
    });
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    const { image } = (await uploaded.json()) as { image: { id: string } };
    await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "image", attrs: { asset: image.id, alt: "The harbor at dusk" } }] }, newLinks: {} });
    const { context, page, asked } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Page actions" }));
      await press(PHONE, page.getByRole("button", { name: "Add a cover…", exact: true }));
      const sheet = page.getByRole("dialog");
      const spot = await spotOf(sheet.getByRole("listitem").getByRole("button").first());
      await holdClock(page);
      await pressSpot(page, PHONE, spot);
      const save = sheet.getByRole("button", { name: "Save", exact: true });
      await save.waitFor();
      await pressSpot(page, PHONE, spot);
      // Which step stands where the picture was depends on how many there are, so one lands on Save itself too.
      await pressSpot(page, PHONE, await spotOf(save));
      // The frame takes the point as a finger lands, before any click.
      const frame = (await sheet.locator("[data-cover-move]").boundingBox())!;
      const marker = sheet.locator("[data-cover-move] button");
      const centered = await marker.getAttribute("aria-label");
      await pressSpot(page, PHONE, { x: frame.x + frame.width / 4, y: frame.y + frame.height / 4 });
      await sleep(300);
      assert.deepEqual(asked.filter((r) => r.endsWith("/cover")), []);
      assert.equal(await marker.getAttribute("aria-label"), centered);
      await pastDoubleTap(page);
      await save.tap();
      await waitFor("the cover saved", async () => asked.some((r) => r.endsWith("/cover")) || null);
    } finally {
      await context.close();
    }
  });
});

describe("a line whose button goes as it is answered", () => {
  /** The size a small phone's page has with its letters at 130%. */
  const phone: Size = { width: 320, height: 568, phone: true };
  type World = { dm: TestAccount; id: string; page: string };
  const changes = async (w: World, body: object) => {
    const at = `/api/campaigns/${w.id}/pages/${w.page}`;
    const { page } = (await (await api(w.dm, "GET", at)).json()) as { page: PageAnswer };
    return api(w.dm, "POST", `${at}/audience`, asShown(page, body));
  };

  for (const { what, prepare, opens, button, gone } of [
    {
      what: "Undo beside a page's box",
      prepare: async () => undefined,
      opens: async (page: Page) => {
        await press(phone, page.getByRole("button", { name: /^Who sees this page/ }));
        const picker = page.getByRole("dialog");
        await press(phone, picker.getByRole("radio", { name: /^The party/ }));
        await press(phone, picker.getByRole("button", { name: "Share with the party", exact: true }));
        await picker.waitFor({ state: "hidden" });
      },
      button: (page: Page) => page.getByRole("button", { name: /^Undo: / }),
      gone: (page: Page) => page.getByText("Mira Vell is back as it was.", { exact: true }),
    },
    {
      what: "Undo beside a value's label",
      prepare: async (w: World) => {
        await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.page}/properties`, { trueValues: { status: "dead" } });
        await changes(w, { audience: "party", item: { kind: "field", key: "status" } });
      },
      opens: async (page: Page) => {
        await press(phone, (await detailsOf(page, (line) => press(phone, line))).getByRole("button", { name: /^Who sees Status/ }));
        const picker = page.getByRole("dialog");
        await press(phone, picker.getByText("Only you", { exact: true }));
        await press(phone, picker.getByRole("button", { name: "Hide from the party", exact: true }));
        await picker.waitFor({ state: "hidden" });
      },
      button: (page: Page) => page.getByRole("button", { name: /^Undo: / }),
      gone: (page: Page) => page.getByText("Status is back as it was.", { exact: true }),
    },
    {
      what: "Reopen in an archived campaign",
      prepare: (w: World) => api(w.dm, "POST", `/api/campaigns/${w.id}/archive`),
      opens: async () => undefined,
      button: (page: Page) => page.getByRole("button", { name: "Reopen", exact: true }),
      gone: (page: Page) => page.getByText("Campaign reopened.", { exact: true }),
    },
    {
      what: "Restore over a page in the trash",
      prepare: (w: World) => api(w.dm, "DELETE", `/api/campaigns/${w.id}/pages/${w.page}`),
      opens: async () => undefined,
      button: (page: Page) => page.getByRole("button", { name: "Restore", exact: true }),
      gone: (page: Page) => page.getByRole("button", { name: "Page actions", exact: true }),
    },
  ]) {
    test(`a second tap where ${what} stood reaches nothing that came up there, at 320 px and 130%`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      await prepare({ ...w, page: made.id });
      const { context, page } = await open(phone, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await lookFromAnotherTab(page, { scale: 130, easyFont: false });
        await opens(page);
        const reached = await countBehind(page);
        const spot = await spotOf(button(page));
        await holdClock(page);
        await pressSpot(page, phone, spot);
        // What shows more waits a turn of the page's clock for a field's text to be stored.
        await page.clock.runFor(1);
        await gone(page).waitFor();
        await button(page).waitFor({ state: "detached" });
        await pressSpot(page, phone, spot);
        await sleep(200);
        assert.equal(await reached(), 1, "the first tap alone");
        await pastDoubleTap(page);
        await pressSpot(page, phone, spot);
        await waitFor("a tap that counts", async () => (await reached()) === 2 || null);
      } finally {
        await context.close();
      }
    });
  }
});

describe("a button that means the next thing once its press is answered", () => {
  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on Add page, the first step still to do, adds one page and opens nothing, and the button stays under the finger, at ${size.width} px`, async () => {
      const w = await table();
      await addMember(w.id, (await signedUpAccount(server, { displayName: "Tamsin" })).email, "player");
      const { context, page, asked } = await open(size, `/c/${w.id}`, w.dm);
      try {
        await page.getByLabel("Name", { exact: true }).fill("Maren Vosk");
        const add = page.getByRole("button", { name: "Add page", exact: true });
        const spot = await spotOf(add);
        const before = await add.boundingBox();
        await holdClock(page);
        await pressSpot(page, size, spot);
        await homeStep(page, 2).line.getByText("Done", { exact: true }).waitFor();
        const opens = page.getByRole("link", { name: "Open", exact: true });
        await opens.waitFor();
        assert.deepEqual(await add.boundingBox(), before);
        await pressSpot(page, size, spot);
        await pressSpot(page, size, await spotOf(opens));
        await sleep(300);
        assert.deepEqual(asked, [`POST /api/campaigns/${w.id}/pages`]);
        assert.equal(await page.getByText("Maren Vosk is added.").isVisible(), true);
        assert.equal(await page.locator("#day-one-name-error").count(), 0, "the emptied field isn't called wrong");
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(opens));
        await page.getByRole("textbox", { name: "Title" }).waitFor();
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a double tap on Archive campaign archives it and never reopens it, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page, asked } = await open(size, `/c/${w.id}/settings`, w.dm);
      try {
        const [archive, reopen] = ["Archive campaign", "Reopen campaign"].map((name) => page.getByRole("region", { name: "Archive", exact: true }).getByRole("button", { name, exact: true })) as [Locator, Locator];
        await spotOf(archive);
        await holdClock(page);
        await pressSpot(page, size, await spotOf(archive));
        await reopen.waitFor();
        await pressSpot(page, size, await spotOf(reopen));
        await sleep(300);
        assert.equal(asked.length, 1, asked.join());
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(reopen));
        await archive.waitFor();
      } finally {
        await context.close();
      }
    });

    test(`a line of Account that shuts takes no tap where it stood for half a second, whether Cancel or the line itself shut it, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page } = await open(size, "/account", w.dm);
      try {
        const line = page.getByRole("region", { name: "Display name", exact: true });
        const field = line.getByLabel("New name", { exact: true });
        const reached = await countBehind(page);
        await holdClock(page);
        for (const shuts of [line.getByRole("button", { name: "Cancel", exact: true }), line.getByRole("heading").getByRole("button")]) {
          await openLine(line);
          await field.waitFor();
          const spot = await spotOf(shuts);
          const before = await reached();
          await pressSpot(page, size, spot);
          await field.waitFor({ state: "hidden" });
          assert.equal(await reached(), before + 1);
          await pressSpot(page, size, spot);
          await sleep(200);
          assert.equal(await reached(), before + 1, "nothing on the page takes the second tap");
          assert.equal(await field.isVisible(), false, "and the line stays shut");
          await pastDoubleTap(page);
        }
      } finally {
        await context.close();
      }
    });

    test(`a double tap on Change password says that it is changed, not that the emptied field is wrong, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page, asked } = await open(size, "/account", w.dm);
      try {
        const card = page.getByRole("region", { name: "Password", exact: true });
        await openLine(card);
        await card.getByLabel("Current password").fill(w.dm.password);
        await card.getByLabel("New password").fill(`${w.dm.password}-again`);
        const change = card.getByRole("button", { name: "Change password", exact: true });
        await spotOf(change);
        await holdClock(page);
        await pressSpot(page, size, await spotOf(change));
        const said = card.getByText("Password changed", { exact: false });
        await said.waitFor();
        await pressSpot(page, size, await spotOf(change));
        await sleep(300);
        assert.equal(await said.isVisible(), true);
        assert.equal(asked.length, 1, asked.join());
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(change));
        await said.waitFor({ state: "hidden" });
      } finally {
        await context.close();
      }
    });

    test(`a second tap where Undo comes up after Delete page leaves the page in the trash, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      const { context, page, asked } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await press(size, page.getByRole("button", { name: "Page actions" }));
        const remove = page.getByRole("button", { name: "Delete page", exact: true });
        await spotOf(remove);
        await holdClock(page);
        await pressSpot(page, size, await spotOf(remove));
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await undo.waitFor();
        asked.length = 0;
        await pressSpot(page, size, await spotOf(undo));
        await sleep(300);
        assert.deepEqual(asked, []);
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(undo));
        await page.getByText("Mira Vell is back.").waitFor();
      } finally {
        await context.close();
      }
    });

    test(`a second tap where Show more stood opens none of the pages it brought, at ${size.width} px`, async () => {
      const w = await table();
      await db.query(
        `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body)
         select gen_random_uuid(), $1, 'person', 'Person ' || lpad(n::text, 3, '0'), '{}', 'dms', (select id from users where email = $2), $3 from generate_series(1, 120) n`,
        [w.id, w.dm.email, JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] })],
      );
      const { context, page } = await open(size, `/c/${w.id}/people`, w.dm);
      try {
        const more = page.getByRole("button", { name: "Show more", exact: true });
        await more.waitFor();
        const at = page.url();
        await spotOf(more);
        await holdClock(page);
        const spot = await spotOf(more);
        await pressSpot(page, size, spot);
        await more.waitFor({ state: "detached" });
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.equal(page.url(), at);
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await waitFor("the page that came up there", async () => page.url() !== at || null);
      } finally {
        await context.close();
      }
    });
  }
});

/** Whether the body being written has the focus. */
function inText(page: Page): Promise<boolean> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { matches(s: string): boolean } | null } }).document.activeElement?.matches("[contenteditable=true]") ?? false);
}

describe("the text bar", () => {
  /** A page of its own text, open to write, with the cursor in its first line. */
  async function writing(size: Size, content: Node[]) {
    const w = await table();
    const made = await newPage(w.dm, w.id, "lore", "The Harbor's Ledger");
    await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content }, newLinks: {} });
    const opened = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
    const bar = opened.page.getByRole("toolbar", { name: "Formatting" });
    await opened.page.getByRole("button", { name: "Add text", exact: true }).waitFor();
    const text = opened.page.locator(".hoard-editor");
    await press(size, text.locator("p").first());
    await waitFor("the cursor in the text", async () => (await inText(opened.page)) || null);
    // On a phone it comes with the cursor.
    await bar.waitFor();
    return { ...opened, w, bar, text };
  }

  /** Where the cursor stands in the text, as its line and its place in it, and the words chosen. */
  const cursorAt = (page: Page) =>
    page.evaluate(() => {
      type Spot = { parentElement: Spot | null; previousSibling: Spot | null; matches?(s: string): boolean };
      const { getSelection } = globalThis as unknown as { getSelection(): { anchorNode: Spot; anchorOffset: number; toString(): string } };
      const { anchorNode, anchorOffset } = getSelection();
      const path: number[] = [anchorOffset];
      for (let at: Spot | null = anchorNode; at !== null && at.matches?.(".hoard-editor") !== true; at = at.parentElement) {
        let before = 0;
        for (let one = at.previousSibling; one !== null; one = one.previousSibling) before++;
        path.unshift(before);
      }
      return { path, chosen: String(getSelection()) };
    });

  /** Whether the text lies on top at a spot. */
  const textAt = (page: Page, spot: { x: number; y: number }) =>
    page.evaluate(({ x, y }) => (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): { closest(s: string): unknown } | null } }).document.elementFromPoint(x, y)?.closest(".hoard-editor") != null, spot);

  /** What a phone tells the page of the part in view, since an emulated one has no keyboard. */
  const view = (page: Page, height: number, offsetTop: number) =>
    page.evaluate(([height, offsetTop]) => {
      const { visualViewport } = globalThis as unknown as { visualViewport: { dispatchEvent(e: Event): void } };
      Object.defineProperty(visualViewport, "height", { configurable: true, value: height });
      Object.defineProperty(visualViewport, "offsetTop", { configurable: true, value: offsetTop });
      visualViewport.dispatchEvent(new Event("resize"));
    }, [height, offsetTop] as const);

  /** What the browser does to the text or a field of the bar as it takes the focus away: nothing says what takes it. */
  const blur = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { blur(): void } } }).document.activeElement.blur());

  test("the link field opens and takes an address in a browser that names nothing the focus goes to, as an iPhone's, at 390 px", async () => {
    const { context, page, bar, text } = await writing(PHONE, [words("Tide tables")]);
    try {
      await page.evaluate(() => {
        const { addEventListener } = globalThis as unknown as { addEventListener(type: string, hear: (e: object) => void, capture: boolean): void };
        for (const type of ["blur", "focusout"]) addEventListener(type, (e) => Object.defineProperty(e, "relatedTarget", { value: null }), true);
      });
      await text.press("ControlOrMeta+a");
      await press(PHONE, bar.getByRole("button", { name: "Link", exact: true }));
      const field = bar.getByRole("combobox", { name: "Address or page" });
      await press(PHONE, field);
      // Longer than the bar waits to ask where the focus went.
      await sleep(300);
      await page.keyboard.type("https://example.com/tides");
      await press(PHONE, bar.getByRole("button", { name: "Save link", exact: true }));
      await text.locator('a[href="https://example.com/tides"]', { hasText: "Tide tables" }).waitFor();
      await waitFor("the cursor back in the text", async () => (await inText(page)) || null);
      // The editor takes the focus once more a drawing later.
      await sleep(100);
      await blur(page);
      await bar.waitFor({ state: "detached" });
    } finally {
      await context.close();
    }
  });

  test("the bar's link field, its address and the words it is for outlast a window that loses the focus, and a field that was left stays closed, at 390 px", async () => {
    const { context, page, bar, text } = await writing(PHONE, [words("Tide tables")]);
    try {
      /** Whether the window has the focus, which Playwright's always does, and the word to the page once it has it again. */
      const focusOn = (on: boolean) =>
        page.evaluate((on) => {
          const w = globalThis as unknown as { document: object; dispatchEvent(e: Event): void };
          Object.defineProperty(w.document, "hasFocus", { configurable: true, value: () => on });
          if (on) w.dispatchEvent(new Event("focus"));
        }, on);
      await text.press("ControlOrMeta+a");
      await press(PHONE, bar.getByRole("button", { name: "Link", exact: true }));
      const field = bar.getByRole("combobox", { name: "Address or page" });
      await field.fill("https://example.com/ti");
      await focusOn(false);
      await blur(page);
      await sleep(300);
      assert.equal(await field.inputValue(), "https://example.com/ti");
      await field.focus();
      await focusOn(true);
      await page.keyboard.type("des");
      await press(PHONE, bar.getByRole("button", { name: "Save link", exact: true }));
      await text.locator('a[href="https://example.com/tides"]', { hasText: "Tide tables" }).waitFor();

      // The window is back, and what had the focus is not.
      await press(PHONE, bar.getByRole("button", { name: "Link", exact: true }));
      await field.waitFor();
      await focusOn(false);
      await blur(page);
      await focusOn(true);
      await bar.waitFor({ state: "detached" });
      await press(PHONE, text.locator("p").first());
      await bar.waitFor();
      assert.equal(await field.count(), 0, "the field was left");
    } finally {
      await context.close();
    }
  });

  for (const size of [SMALL, PHONE, TABLET, LAPTOP]) {
    test(`a double tap on Table makes one table and takes no row from it, and the button stays under the finger, at ${size.width} px`, async () => {
      const { context, page, bar, text } = await writing(size, [words("Kept by Mira."), words("Every barrel, by its mark.")]);
      try {
        const icon = bar.getByRole("button", { name: "Table", exact: true });
        const spot = await spotOf(icon);
        await holdClock(page);
        await pressSpot(page, size, spot);
        await bar.getByRole("group", { name: "Table" }).waitFor();
        const box = (await icon.boundingBox())!;
        assert.deepEqual({ x: box.x + box.width / 2, y: box.y + box.height / 2 }, spot);
        await pressSpot(page, size, spot);
        await sleep(200);
        assert.equal(await text.locator("table").count(), 1);
        assert.equal(await text.locator("tr").count(), 3);
        // Its own menu takes one tap after another once a double tap is over.
        await pastDoubleTap(page);
        const add = await spotOf(bar.getByRole("button", { name: "Add row below", exact: true }));
        await pressSpot(page, size, add);
        await pressSpot(page, size, add);
        await waitFor("two more rows", async () => (await text.locator("tr").count()) === 5 || null);
        // With the cursor in a table its menu is open already, and a double tap still makes one.
        await pastDoubleTap(page);
        const again = await spotOf(icon);
        await pressSpot(page, size, again);
        await waitFor("the second table", async () => (await text.locator("table").count()) === 2 || null);
        await pressSpot(page, size, again);
        await sleep(200);
        assert.equal(await text.locator("table").count(), 2);
      } finally {
        await context.close();
      }
    });
  }

  // What a phone's keyboard leaves of the window: held upright, on the smallest one with letters twice as large, and on its side.
  for (const [width, height, twice, line] of [[375, 330, false, "Delete column"], [320, 380, true, "Delete table"], [568, 180, false, "Add row above"]] as const) {
    test(`a double tap on the table's three dots opens their list and presses none of its lines, which come up over the dots, at ${width} by ${height} px${twice ? " with letters twice as large" : ""}`, async () => {
      const { context, page, bar, text } = await writing({ width, height, phone: true }, [words("Kept by Mira.")]);
      try {
        await press(PHONE, bar.getByRole("button", { name: "Table", exact: true }));
        await bar.getByRole("group", { name: "Table", exact: true }).waitFor();
        if (twice) {
          await page.evaluate(doubleLetters);
          // The list is drawn once it opens, and its letters are larger before it shows.
          await page.evaluate(() => {
            type El = { style: { fontSize: string }; querySelectorAll?(s: string): ArrayLike<El> };
            const w = globalThis as unknown as { document: { body: unknown }; getComputedStyle(el: El): { fontSize: string }; MutationObserver: new (run: (all: Array<{ addedNodes: ArrayLike<El> }>) => void) => { observe(el: unknown, how: object): void } };
            new w.MutationObserver((all) => {
              for (const { addedNodes } of all) for (const el of Array.from(addedNodes)) for (const one of Array.from(el.querySelectorAll?.("[data-opens-over] button") ?? [])) one.style.fontSize = `${Number.parseFloat(w.getComputedStyle(one).fontSize) * 2}px`;
            }).observe(w.document.body, { childList: true, subtree: true });
          });
        }
        const cells = text.locator("td, th");
        const made = await cells.count();
        const spot = await spotOf(bar.getByRole("button", { name: "More for this table", exact: true }));
        await holdClock(page);
        await pressSpot(page, PHONE, spot);
        const list = bar.getByRole("group", { name: "More for this table", exact: true });
        await list.waitFor();
        const under = await page.evaluate(({ x, y }) => (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): { closest(s: string): { textContent: string } | null } | null } }).document.elementFromPoint(x, y)?.closest("[data-opens-over] button")?.textContent, spot);
        assert.equal(under, line, "what lies over the dots");
        await pressSpot(page, PHONE, spot);
        await sleep(200);
        assert.deepEqual([await cells.count(), await list.count()], [made, 1]);
        await pastDoubleTap(page);
        await pressSpot(page, PHONE, spot);
        await waitFor("a tap that counts", async () => (await cells.count()) !== made || null);
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [{ ...TABLET, width: 1024, height: 768 }, LAPTOP]) {
    test(`a double tap on Link or Image leaves open the row that the first one opened, at ${size.width} px`, async () => {
      const { context, page, bar } = await writing(size, [words("Kept by Mira.")]);
      try {
        let picking = 0;
        page.on("filechooser", () => picking++);
        await holdClock(page);
        for (const [name, opens] of [["Link", "Save link"], ["Image", "Choose a picture"]] as const) {
          const spot = await spotOf(bar.getByRole("button", { name, exact: true }));
          const inRow = bar.getByRole("button", { name: opens, exact: true });
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          await inRow.waitFor();
          await pressSpot(page, size, spot);
          await sleep(200);
          assert.equal(await inRow.count(), 1, `${name}'s row stays open`);
          assert.equal(picking, 0);
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          await inRow.waitFor({ state: "hidden" });
        }
        await pastDoubleTap(page);
        // Neither row moves a button of the bar, so a press on the next one counts at once.
        const image = await spotOf(bar.getByRole("button", { name: "Image", exact: true }));
        await pressSpot(page, size, await spotOf(bar.getByRole("button", { name: "Link", exact: true })));
        await bar.getByRole("button", { name: "Save link", exact: true }).waitFor();
        await pressSpot(page, size, image);
        await bar.getByRole("button", { name: "Choose a picture", exact: true }).waitFor();
      } finally {
        await context.close();
      }
    });
  }

  test("Enter pressed twice on Link opens its field and sends nothing from it, on a wide window", async () => {
    const { context, page, bar } = await writing(LAPTOP, [words("Kept by Mira.")]);
    try {
      const link = bar.getByRole("button", { name: "Link", exact: true });
      const refused = bar.getByRole("status").filter({ hasText: "Use an address that starts with https:// or mailto:." });
      await link.focus();
      // To it by keys. The button stands outside the row that its first press brings in, which takes the focus.
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await holdClock(page);
      await pastDoubleTap(page);
      await page.keyboard.press("Enter");
      await bar.getByRole("button", { name: "Save link", exact: true }).waitFor();
      await page.keyboard.press("Enter");
      await sleep(200);
      assert.equal(await refused.count(), 0);
      await pastDoubleTap(page);
      await page.keyboard.press("Enter");
      await refused.waitFor();
    } finally {
      await context.close();
    }
  });

  // Each lies over the text, or pushes it down, and goes as its line is pressed.
  const goes: Array<{ what: string; first: Node; gone: string; open(page: Page, size: Size, bar: Locator): Promise<Locator> }> = [
    {
      what: "a page in the @ menu",
      first: words("Kept by "),
      gone: "The Harbormaster",
      open: async (page) => {
        await page.keyboard.type("@Harbormas");
        return page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /^The Harbormaster/ });
      },
    },
    {
      what: "the row of the @ menu that makes a page",
      first: words("Kept by "),
      gone: "Grenna",
      open: async (page) => {
        await page.keyboard.type("@Grenna");
        return page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /^Create / });
      },
    },
    {
      what: "a block in the / menu",
      first: { type: "paragraph" },
      gone: "",
      open: async (page, size) => {
        // Its line does what it says before the click, so the last click before it is one elsewhere (WORDS-OPUS-8).
        await press(size, page.getByRole("textbox", { name: "Page text" }).getByText(/^Barrel 6 /));
        await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
        await page.keyboard.type("/head");
        return page.getByRole("listbox", { name: "Blocks" }).getByRole("option", { name: "Heading 2" });
      },
    },
    {
      what: "a page in the link field's list",
      first: words("Kept by "),
      gone: "The Harbormaster",
      open: async (page, size, bar) => {
        await press(size, bar.getByRole("button", { name: "Link", exact: true }));
        await page.keyboard.type("Harbormas");
        return bar.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /^The Harbormaster/ });
      },
    },
    {
      what: "Remove link",
      first: words("Kept by the harbor.", "https://example.com/docks"),
      gone: "",
      open: async (_page, _size, bar) => bar.getByRole("button", { name: "Remove link", exact: true }),
    },
    {
      what: "Delete table",
      first: { type: "table", content: [1, 2].map(() => ({ type: "tableRow", content: [1, 2].map(() => ({ type: "tableCell", content: [words("Kept")] })) })) },
      gone: "",
      open: async (page, size, bar) => {
        if (size === PHONE) {
          await press(size, bar.getByRole("button", { name: "More for this table", exact: true }));
          await pastDoubleTap(page);
        }
        return bar.getByRole("button", { name: "Delete table", exact: true });
      },
    },
  ];
  for (const { what, first, gone, open: opened } of goes) {
    for (const size of [PHONE, LAPTOP]) {
      test(`a double tap on ${what} leaves the cursor where the first one put it, so what is typed next writes over nothing, at ${size.width} px`, async () => {
        const barrels = Array.from({ length: 24 }, (_, i) => words(`Barrel ${i + 1} stands by the old crane, with its mark and its owner on the lid.`));
        const { context, page, w, bar, text } = await writing(size, [first, ...barrels]);
        try {
          await newPage(w.dm, w.id, "person", "The Harbormaster");
          await page.keyboard.press("Meta+ArrowRight");
          const line = await opened(page, size, bar);
          const spot = await spotOf(line);
          await holdClock(page);
          await pressSpot(page, size, spot);
          await line.waitFor({ state: "detached" });
          if (gone !== "") await text.getByText(gone, { exact: true }).waitFor();
          assert.equal(await textAt(page, spot), true, "the text lies under the second tap");
          const put = await cursorAt(page);
          await pressSpot(page, size, spot);
          await sleep(200);
          assert.deepEqual(await cursorAt(page), put);
          const was = await text.textContent();
          await page.keyboard.type("zz");
          assert.equal((await text.textContent())!.replace("zz", ""), was);
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          assert.notDeepEqual(await cursorAt(page), put, "a tap that counts");
        } finally {
          await context.close();
        }
      });
    }
  }

  test("a double click on a word of the text, which shuts an @ menu whose page couldn't be made, chooses the word, on a wide window (WORDS-OPUS-6)", async () => {
    const { context, page, w, text } = await writing(LAPTOP, [words("Kept by "), ...Array.from({ length: 24 }, (_, i) => words(`Barrel ${i + 1} stands by the old crane.`))]);
    try {
      await page.route(`${server.origin}/api/campaigns/${w.id}/pages`, (route) => (route.request().method() === "POST" ? route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: "storage_full" }) }) : route.continue()));
      await page.keyboard.press("Meta+ArrowRight");
      await page.keyboard.type("@Grenna");
      const menu = page.getByRole("listbox", { name: "Pages" });
      await press(LAPTOP, menu.getByRole("option", { name: /^Create / }));
      await page.getByRole("status").filter({ hasText: /storage|space/i }).first().waitFor();
      const box = (await text.getByText("Barrel 8 stands by the old crane.", { exact: true }).boundingBox())!;
      await page.mouse.move(box.x + 20, box.y + box.height / 2);
      await holdClock(page);
      for (const clickCount of [1, 2]) {
        await page.mouse.down({ clickCount });
        await page.mouse.up({ clickCount });
        // The editor takes in where the cursor went a moment later, well within a double click's time.
        await waitFor("the menu shut", async () => (await page.clock.runFor(20), (await menu.count()) === 0) || null);
      }
      await sleep(200);
      assert.equal(await page.evaluate(() => String((globalThis as unknown as { getSelection(): unknown }).getSelection()).trim()), "Barrel");
    } finally {
      await context.close();
    }
  });

  for (const size of [SMALL, PHONE]) {
    test(`a double tap on a link low on the window leaves it as it was, whatever the bar brings over it, at ${size.width} px`, async () => {
      const many = Array.from({ length: 30 }, (_, i) => words(`Barrel ${i + 1}.`));
      const { context, page, bar, text } = await writing(size, [words("Kept by Mira."), ...many, words("The Docks and every harbor along the coast", "https://example.com/docks"), ...many]);
      try {
        const link = text.locator("a");
        const remove = bar.getByRole("button", { name: "Remove link", exact: true });
        // Its last line just over the bar, where the row with its address comes in.
        const foot = async () => {
          const box = (await link.boundingBox())!;
          return { x: box.x, right: box.x + box.width, y: box.y + box.height };
        };
        const barTop = (await bar.boundingBox())!.y;
        await page.evaluate((by) => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, by), (await foot()).y - barTop + 8);
        await holdClock(page);
        const at = await foot();
        // Every 40 px along it, so each button that comes there is met.
        for (let x = at.x + 12; x < at.right - 4; x += 40) {
          const spot = { x, y: at.y - 14 };
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          if (!(await remove.isVisible())) await remove.waitFor({ timeout: 2_000 }).catch(() => undefined);
          if (!(await remove.isVisible())) continue; // Past the words of its last line.
          await pressSpot(page, size, spot);
          await sleep(100);
          assert.equal(await link.count(), 1, `the link stands after two taps at ${Math.round(x)} px`);
          assert.equal(await bar.getByRole("button", { name: "Save link", exact: true }).count(), 0);
          assert.equal(context.pages().length, 1);
          assert.equal(await inText(page), true, `the cursor stays in the text after two taps at ${Math.round(x)} px`);
          await pastDoubleTap(page);
          await pressSpot(page, size, { x: 60, y: 200 });
          await remove.waitFor({ state: "hidden" });
        }
      } finally {
        await context.close();
      }
    });

    test(`a double tap on a word low on the window, over which the bar comes as the text takes the cursor, adds nothing to the text, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "lore", "The Harbor's Ledger");
      await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: Array.from({ length: 40 }, () => words("Every barrel, by its mark and its owner.")) }, newLinks: {} });
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        const text = page.locator(".hoard-editor");
        await page.evaluate(() => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, 400));
        // Where **Divider** comes to stand once the text has the cursor, and lines of the text before.
        const divider = bar.getByRole("button", { name: "Divider", exact: true });
        await press(size, text.locator("p").nth(16));
        await bar.waitFor();
        const spot = await spotOf(divider);
        await blur(page);
        await bar.waitFor({ state: "detached" });
        await holdClock(page);
        const html = await text.innerHTML();
        await pressSpot(page, size, spot);
        await bar.waitFor();
        await pressSpot(page, size, spot);
        await sleep(200);
        assert.equal(await text.innerHTML(), html);
      } finally {
        await context.close();
      }
    });

    test(`a tap that lands on the bar as the keyboard lifts it under the finger adds nothing to the text, and one after the page was panned beneath it counts, at ${size.width} px`, async () => {
      const { context, page, bar, text } = await writing(size, [words("Kept by Mira.")]);
      try {
        const foot = async () => {
          const box = (await bar.boundingBox())!;
          return box.y + box.height;
        };
        const divider = bar.getByRole("button", { name: "Divider", exact: true });
        const rules = text.locator("hr");
        await holdClock(page);
        await pastDoubleTap(page);
        await view(page, size.height - 300, 0);
        await waitFor("the bar above the keyboard", async () => (await foot()) === size.height - 300 || null);
        await pressSpot(page, size, await spotOf(divider));
        await sleep(200);
        assert.equal(await rules.count(), 0);
        await pastDoubleTap(page);
        await view(page, size.height - 300, 40);
        await waitFor("the page panned", async () => (await foot()) === size.height - 260 || null);
        await pressSpot(page, size, await spotOf(divider));
        await waitFor("a divider", async () => (await rules.count()) === 1 || null);
      } finally {
        await context.close();
      }
    });

    test(`pages to link that need more room than the keyboard leaves scroll over the bar's icons, which stay, at ${size.width} px`, async () => {
      const { w, context, page, bar, text } = await writing(size, [words("Kept by Mira.")]);
      try {
        for (let i = 1; i <= 8; i++) await newPage(w.dm, w.id, "place", `Harbor ${i}`);
        const inView = 320;
        await view(page, inView, 0);
        await press(size, bar.getByRole("button", { name: "Link", exact: true }));
        const field = bar.getByRole("combobox", { name: "Address or page" });
        await field.fill("Harbor");
        const rows = bar.getByRole("option", { name: /^Harbor \d/ });
        await waitFor("every page", async () => (await rows.count()) === 8 || null);
        const box = (await bar.boundingBox())!;
        assert.ok(box.y >= 0 && box.y + box.height === inView, `the bar stands in view: ${JSON.stringify(box)}`);
        const [first, last, typed] = [await bar.getByRole("button", { name: "Undo", exact: true }).boundingBox(), await bar.getByRole("button", { name: "Divider", exact: true }).boundingBox(), await field.boundingBox()];
        assert.ok(typed!.y >= 0 && typed!.y + typed!.height <= first!.y && last!.y + last!.height <= inView, `the field over the icons, and each in view: ${JSON.stringify([typed, first, last])}`);
        // The arrows bring the row they pick into view, and a tap reaches it there.
        for (let i = 1; i < 8; i++) await page.keyboard.press("ArrowDown");
        const picked = bar.locator('[role="option"][aria-selected="true"]');
        const chosen = (await picked.innerText()).split("\n")[0]!;
        const at = (await picked.boundingBox())!;
        assert.ok(at.y >= 0 && at.y + at.height <= first!.y, `the row picked is in view: ${JSON.stringify([at, first])}`);
        await pressSpot(page, size, { x: at.x + at.width / 2, y: at.y + at.height / 2 });
        await waitFor("the link", async () => (await text.innerText()).includes(chosen) || null);
      } finally {
        await context.close();
      }
    });
  }
});

describe("a sheet", () => {
  test("a double tap on Cancel in the cover's sheet closes it and reaches nothing behind it, on a phone", async () => {
    const w = await table();
    const made = await newPage(w.dm, w.id, "person", "Mira Vell");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Page actions" }));
      await press(PHONE, page.getByRole("button", { name: "Add a cover…", exact: true }));
      const sheet = page.getByRole("dialog");
      await closesAlone(page, PHONE, sheet, sheet.getByRole("button", { name: "Cancel", exact: true }));
    } finally {
      await context.close();
    }
  });

  for (const size of [SMALL, PHONE]) {
    test(`a double tap on Close, or on a list, in the index closes it and reaches nothing on the page then on screen, at ${size.width} px`, async () => {
      const w = await table();
      for (const by of ["Close", "Trash"]) {
        const { context, page } = await open(size, `/c/${w.id}`, w.dm);
        try {
          await press(size, page.getByRole("button", { name: "Menu", exact: true }));
          const sheet = page.getByRole("dialog", { name: "Index" });
          const button = by === "Close" ? sheet.getByRole("button", { name: by, exact: true }) : sheet.getByRole("link", { name: /^Trash/ });
          await closesAlone(page, size, sheet, button, by === "Close" ? 200 : 0);
        } finally {
          await context.close();
        }
      }
    });
  }

  for (const size of [SMALL, PHONE, TABLET]) {
    test(`a double tap on Image opens Add an image and leaves it open, and one on Cancel closes it and reaches nothing in the text, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "lore", "The Harbor's Ledger");
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const sheet = page.getByRole("dialog", { name: "Add an image" });
        // A phone's bar comes with the cursor.
        await press(size, page.getByRole("button", { name: "Add text", exact: true }));
        await opensOnce(page, size, page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name: "Image", exact: true }), sheet);
        await closesAlone(page, size, sheet, sheet.getByRole("button", { name: "Cancel", exact: true }));
      } finally {
        await context.close();
      }
    });
  }

  for (const size of [SMALL, PHONE, LAPTOP]) {
    test(`a double tap on Show QR code opens the code and leaves it open, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        await press(size, page.getByRole("button", { name: "Make invite", exact: true }));
        await opensOnce(page, size, page.getByRole("button", { name: "Show QR code", exact: true }), page.getByRole("dialog", { name: /^Scan to join/ }));
      } finally {
        await context.close();
      }
    });

    test(`a double tap on Done, where an invite's Revoke stands behind it, closes the QR code and revokes nothing, at ${size.width} px`, async () => {
      const w = await table();
      for (let i = 0; i < 5; i++) await newInvite(server, w.dm, w.id);
      const { context, page, asked } = await open(size, `/c/${w.id}/members`, w.dm);
      try {
        await press(size, page.getByRole("button", { name: "Make invite", exact: true }));
        const sheet = page.getByRole("dialog", { name: /^Scan to join/ });
        const show = page.getByRole("button", { name: "Show QR code", exact: true });
        const done = sheet.getByRole("button", { name: "Done", exact: true });
        await press(size, show);
        await sheet.waitFor();
        const over = (await done.boundingBox())!;
        await press(size, done);
        await sheet.waitFor({ state: "hidden" });
        // The page scrolled so that a Revoke stands where Done comes up.
        const revokes = page.getByRole("region", { name: "Invites that still work" }).getByRole("button", { name: REVOKE });
        await waitFor("six invites", async () => (await revokes.count()) === 6 || null);
        const away = (await revokes.nth(2).boundingBox())!;
        await page.evaluate((by) => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, by), away.y - over.y);
        const revoke = (await revokes.nth(2).boundingBox())!;
        const spot = { x: Math.max(revoke.x + revoke.width / 2, over.x + 4), y: revoke.y + revoke.height / 2 };
        await holdClock(page);
        await show.dispatchEvent("click");
        await sheet.waitFor();
        asked.length = 0;
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await sheet.waitFor({ state: "hidden" });
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.equal(await askedOf(page).count(), 0, "Revoke does not even ask");
        // The same tap a moment later is one of its own, which shows that Revoke was there.
        await pastDoubleTap(page);
        await pressSpot(page, size, spot);
        await askedOf(page).waitFor();
        assert.deepEqual(asked, []);
      } finally {
        await context.close();
      }
    });
  }

  test("a second tap where Add a cover stood chooses no picture and closes nothing, on a phone", async () => {
    const w = await table();
    const made = await newPage(w.dm, w.id, "person", "Mira Vell");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      let picking = 0;
      page.on("filechooser", () => picking++);
      await press(PHONE, page.getByRole("button", { name: "Page actions" }));
      const add = page.getByRole("button", { name: "Add a cover…", exact: true });
      const spot = await spotOf(add);
      const sheet = page.getByRole("dialog");
      await holdClock(page);
      await pressSpot(page, PHONE, spot);
      await sheet.waitFor();
      await pressSpot(page, PHONE, spot);
      const choose = await spotOf(sheet.getByRole("button", { name: "Choose a picture", exact: true }));
      await pressSpot(page, PHONE, choose);
      await sleep(200);
      assert.equal(await sheet.isVisible(), true, "the sheet stays open");
      assert.equal(picking, 0);
      await pastDoubleTap(page);
      await pressSpot(page, PHONE, choose);
      await waitFor("the file picker", async () => picking === 1 || null);
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    test(`Choose a picture opens the file picker at once for somebody who goes to it by keys, in Add an image and in the cover's sheet, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        let picking = 0;
        page.on("filechooser", () => picking++);
        const choose = page.getByRole("button", { name: "Choose a picture", exact: true });
        const goes = async (opener: Locator) => {
          const before = picking;
          await opener.focus();
          await page.keyboard.press("Enter");
          await choose.waitFor();
          await choose.focus();
          // Away and back, which says that they mean this button. No time has passed since it came up. On a phone it's the last one there.
          for (const key of size.phone ? ["Shift+Tab", "Tab"] : ["Tab", "Shift+Tab"]) await page.keyboard.press(key);
          await page.keyboard.press("Enter");
          await waitFor("the file picker", async () => picking === before + 1 || null);
        };
        // A phone's bar comes with the cursor, and takes no press for a moment then.
        await press(size, page.getByRole("button", { name: "Add text", exact: true }));
        const image = page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name: "Image", exact: true });
        await image.waitFor();
        await holdClock(page);
        await pastDoubleTap(page);
        await goes(image);
        await pastDoubleTap(page);
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await choose.waitFor({ state: "hidden" });
        await pastDoubleTap(page);
        await page.getByRole("button", { name: "Page actions" }).click();
        await goes(page.getByRole("button", { name: "Add a cover…", exact: true }));
      } finally {
        await context.close();
      }
    });
  }

  test("Enter held on a button is one press, wherever it sends the focus, on a wide window", async () => {
    const w = await table();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const { context, page, asked } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    /** As a keyboard sends it: down again and again until it is let go, here once the half second after a sheet closes is over. */
    const hold = async (target: Locator, until: () => Promise<unknown>) => {
      await target.focus();
      await page.keyboard.down("Enter");
      await until();
      await pastDoubleTap(page);
      for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
      await sleep(200);
      await page.keyboard.up("Enter");
    };
    try {
      await holdClock(page);
      const picker = page.getByRole("dialog", { name: "Who sees this page" });
      await page.getByRole("button", { name: "Who sees this page: Only you", exact: true }).click();
      const cancel = picker.getByRole("button", { name: "Cancel", exact: true });
      await page.clock.runFor(300);
      await cancel.waitFor();
      await pastDoubleTap(page);
      await hold(cancel, () => picker.waitFor({ state: "hidden" }));
      assert.equal(await picker.count(), 0);
      const actions = page.getByRole("button", { name: "Page actions" });
      const menu = page.getByRole("group", { name: "Page actions" });
      await hold(actions, () => menu.waitFor());
      assert.equal(await menu.isVisible(), true);
      assert.deepEqual(asked, []);
      // In the text each repeat is a new line.
      const text = page.locator(".hoard-editor[contenteditable=true]");
      const lines = await text.locator("p").count();
      await text.click();
      await page.keyboard.down("Enter");
      for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
      await waitFor("a line for each", async () => (await text.locator("p").count()) === lines + 4 || null);
    } finally {
      await context.close();
    }
  });

  test("Enter pressed twice on Show QR code opens the code and leaves it open, on a wide window", async () => {
    const w = await table();
    const { context, page } = await open(LAPTOP, `/c/${w.id}/members`, w.dm);
    try {
      await press(LAPTOP, page.getByRole("button", { name: "Make invite", exact: true }));
      const sheet = page.getByRole("dialog", { name: /^Scan to join/ });
      const show = page.getByRole("button", { name: "Show QR code", exact: true });
      // The words for the invite take the focus once it is made, and Tab goes on from them.
      await waitFor("the invite's words with the focus", async () => (await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } | null } }).document.activeElement?.getAttribute("role"))) === "status" || null);
      await show.focus();
      // To it by keys, as somebody would go there, which says nothing of what they press in the sheet.
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await holdClock(page);
      for (const opening of ["first", "second"]) {
        await pastDoubleTap(page);
        await page.keyboard.press("Enter");
        await sheet.waitFor();
        await page.keyboard.press("Enter");
        await sleep(200);
        assert.equal(await sheet.isVisible(), true, `the ${opening} time`);
        await pastDoubleTap(page);
        await page.keyboard.press("Enter");
        await sheet.waitFor({ state: "hidden" });
      }
    } finally {
      await context.close();
    }
  });
});

describe("what a press brings", () => {
  for (const size of [PHONE, LAPTOP]) {
    /** Two taps on one spot, with `up` between them, which waits for what the first one brings. Where `next` is given, that is what stands there by then. */
    const twice = async (page: Page, target: Locator, up: () => Promise<unknown>, next?: Locator) => {
      const spot = await spotOf(target);
      await holdClock(page);
      await pressSpot(page, size, spot);
      await up();
      if (next !== undefined) await standsAt(next, spot);
      await pressSpot(page, size, spot);
      await sleep(200);
      return spot;
    };

    test(`a second tap on Sign in, which comes up under Save password, or on the first campaign, which comes up under Sign in, opens nothing, at ${size.width} px`, async () => {
      const w = await table();
      const link = (await admin(server, ["reset-link", w.dm.email])).split("\n").find((line) => line.includes("/reset#token="))!.trim();
      const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, isMobile: size.phone, hasTouch: size.phone });
      const page = await context.newPage();
      try {
        await page.goto(link);
        await page.getByLabel("New password", { exact: true }).fill("harbor-kettle-otter-lantern-maple");
        const save = page.getByRole("button", { name: "Save password", exact: true });
        const forgot = page.getByRole("link", { name: "Forgot password?", exact: true });
        await twice(page, save, () => forgot.waitFor(), forgot);
        await sleep(200);
        assert.equal(new URL(page.url()).pathname, "/signin");
        await pastDoubleTap(page);

        await page.getByLabel("Password", { exact: true }).fill("harbor-kettle-otter-lantern-maple");
        const signIn = await spotOf(page.getByRole("button", { name: "Sign in", exact: true }));
        await pressSpot(page, size, signIn);
        const first = page.getByRole("link", { name: /^Lanterns of Vel/ }).first();
        await first.waitFor();
        const at = page.url();
        await standsAt(first, signIn);
        await pressSpot(page, size, signIn);
        await sleep(200);
        assert.equal(page.url(), at);
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(first));
        await waitFor("the campaign", async () => page.url() !== at || null);
      } finally {
        await context.close();
      }
    });

    test(`a second tap on Forgot password?, which comes up under Delete my account, or on a field, which comes up under Sign out on Sign up, does nothing, at ${size.width} px`, async () => {
      const gone = await signedUpAccount(server, { displayName: "Bree" });
      const leaving = await open(size, "/account", gone);
      try {
        const card = leaving.page.getByRole("region", { name: "Delete account", exact: true });
        await press(size, card.getByRole("button", { name: "Delete account", exact: true }));
        await card.getByLabel("Current password", { exact: true }).fill(gone.password);
        const forgot = leaving.page.getByRole("link", { name: "Forgot password?", exact: true });
        await twice(leaving.page, card.getByRole("button", { name: "Delete my account", exact: true }), () => forgot.waitFor(), forgot);
        assert.equal(new URL(leaving.page.url()).pathname, "/signin");
        await pastDoubleTap(leaving.page);
        await pressSpot(leaving.page, size, await spotOf(forgot));
        await waitFor("Forgot password", async () => new URL(leaving.page.url()).pathname === "/forgot" || null);
      } finally {
        await leaving.context.close();
      }

      const invite = (await makeInvite(server)).slice(server.origin.length);
      const joining = await open(size, invite, await signedUpAccount(server, { displayName: "Bree" }));
      try {
        const field = joining.page.getByLabel("Display name", { exact: true });
        const typing = () => field.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === (el as unknown));
        await twice(joining.page, joining.page.getByRole("button", { name: "Sign out", exact: true }), () => field.waitFor(), field);
        assert.equal(await typing(), false, "no keyboard comes up");
        await pastDoubleTap(joining.page);
        await pressSpot(joining.page, size, await spotOf(field));
        assert.equal(await typing(), true);
      } finally {
        await joining.context.close();
      }
    });

    test(`a double tap on the page's menu or the account's opens it and leaves it open, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        for (const [button, line] of [
          [page.getByRole("button", { name: "Page actions", exact: true }), page.getByRole("button", { name: "Delete page", exact: true })],
          [page.getByRole("button", { name: "Account: Ash", exact: true }), page.getByRole("button", { name: "Sign out", exact: true })],
        ] as const) {
          const spot = await twice(page, button, () => line.waitFor());
          assert.equal(await line.isVisible(), true, "it stays open");
          await pastDoubleTap(page);
          await pressSpot(page, size, spot);
          await line.waitFor({ state: "hidden" });
          await pastDoubleTap(page);
        }
      } finally {
        await context.close();
      }
    });

    test(`a double tap on an Add leaves the field it brought in open and with the focus, and adds one, at ${size.width} px`, async () => {
      const w = await table();
      const made = await newPage(w.dm, w.id, "person", "Mira Vell");
      await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [words("Mira keeps the ledger.")] }, newLinks: {} });
      const { context, page, asked } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const panel = await detailsOf(page);
        const focused = (field: Locator) => field.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === (el as unknown));
        for (const [add, field] of [
          [panel.getByRole("button", { name: "Add Status only you see", exact: true }), panel.getByLabel("Status, only you", { exact: true })],
          [panel.getByRole("button", { name: "Add a name", exact: true }), panel.getByLabel("Other name", { exact: true })],
          [panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }), panel.getByLabel(valueWords.aliasLabel, { exact: true })],
        ] as const) {
          await twice(page, add, () => field.waitFor());
          assert.equal(await field.isVisible(), true, "the field stays");
          assert.equal(await focused(field), true, "and what is typed next goes in it");
          await pastDoubleTap(page);
        }
        const text = page.locator(".hoard-editor");
        await twice(page, page.getByRole("button", { name: "Add text", exact: true }), () => waitFor("a line more", async () => (await text.locator(":scope > p").count()) === 2 || null));
        assert.equal(await text.locator(":scope > p").count(), 2);
        await pastDoubleTap(page);
        await page.keyboard.type("She owes the docks.");
        await twice(page, page.getByRole("button", { name: "Add a secret", exact: true }), () => text.locator(".hoard-secret").first().waitFor());
        assert.equal(await text.locator(".hoard-secret").count(), 1);
        assert.deepEqual(asked.filter((a) => !a.endsWith("/body")), []);
      } finally {
        await context.close();
      }
    });

    test(`a quick tap elsewhere, right after one that brought a field in, counts, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page } = await open(size, `/c/${w.id}/pages/${(await newPage(w.dm, w.id, "person", "Mira Vell")).id}`, w.dm);
      try {
        const panel = await detailsOf(page);
        const add = await spotOf(panel.getByRole("button", { name: "Add a name", exact: true }));
        const status = await spotOf(panel.getByRole("button", { name: "Add Status only you see", exact: true }));
        assert.ok(Math.hypot(add.x - status.x, add.y - status.y) > DOUBLE_TAP_PX, "out of a second tap's reach");
        await holdClock(page);
        await pressSpot(page, size, add);
        await panel.getByLabel("Other name", { exact: true }).waitFor();
        await pressSpot(page, size, status);
        await panel.getByLabel("Status, only you", { exact: true }).waitFor();
      } finally {
        await context.close();
      }
    });

    test(`a press on what stands under a new name's field counts as the field is left, whether a name was typed or not, at ${size.width} px`, async () => {
      const w = await table();
      const { context, page } = await open(size, `/c/${w.id}/pages/${(await newPage(w.dm, w.id, "person", "Mira Vell")).id}`, w.dm);
      try {
        for (const name of ["", "The Reeve"]) {
          await page.reload();
          const panel = await detailsOf(page);
          await press(size, panel.getByRole("button", { name: "Add a name", exact: true }));
          await panel.getByLabel("Other name", { exact: true }).fill(name);
          await press(size, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
          await panel.getByLabel(valueWords.aliasLabel, { exact: true }).waitFor();
          await panel.getByRole("button", { name: "Remove The Reeve from Other names", exact: true }).waitFor({ state: name === "" ? "detached" : "visible" });
        }
      } finally {
        await context.close();
      }
    });

    test(`a press counts right after one that took Try again away while a read by itself was out, at ${size.width} px (WORDS-OPUS-12)`, async () => {
      const w = await table();
      await addMember(w.id, (await signedUpAccount(server, { displayName: "Bree" })).email, "dm");
      const { context, page } = await open(size, `/c/${w.id}/places`, w.dm);
      try {
        const again = page.getByRole("button", { name: "Try again", exact: true });
        let out = false;
        /** Fails the reads of `path` until one by itself is out, which stays out. */
        const waits = async (path: string, opens: () => Promise<void>) => {
          out = false;
          let hangs = false;
          await page.route((url) => url.pathname === `/api/campaigns/${w.id}/${path}`, (route) => (hangs ? void (out = true) : cutOff(route)));
          await opens();
          await again.waitFor();
          hangs = true;
          await page.evaluate(() => (globalThis as unknown as { dispatchEvent(e: Event): void }).dispatchEvent(new Event("online")));
          await waitFor("the read by itself", async () => out || null);
        };
        await waits("pages", async () => void (await page.reload()));
        const order = await spotOf(page.getByRole("radio", { name: "Last changed", exact: true }));
        const menu = page.getByRole("button", { name: "Account: Ash", exact: true });
        const account = await spotOf(menu);
        await hurried(page);
        await pressSpot(page, size, order);
        await again.waitFor({ state: "detached" });
        await pressSpot(page, size, account);
        await waitFor("the account menu", async () => (await menu.getAttribute("aria-expanded")) === "true" || null);

        const card = page.getByRole("region", { name: "Leave campaign" });
        const leave = card.getByRole("button", { name: "Leave campaign", exact: true }).first();
        await waits("members", async () => {
          await page.goto(`${server.origin}/c/${w.id}/settings`);
          await press(size, leave);
        });
        const cancel = await spotOf(card.getByRole("button", { name: "Cancel", exact: true }));
        // The step's own guard holds presses for a moment after **Try again** came into it.
        await sleep(600);
        await hurried(page);
        await pressSpot(page, size, cancel);
        await again.waitFor({ state: "detached" });
        // The page is shorter without the step, and scrolled back by what it lost.
        const opener = await spotOf(leave);
        assert.ok(Math.hypot(cancel.x - opener.x, cancel.y - opener.y) > DOUBLE_TAP_PX, "out of a second tap's reach");
        await pressSpot(page, size, opener);
        await again.waitFor();
      } finally {
        await context.close();
      }
    });

    test(`a double tap on New page's Cancel goes back to the list and opens no page of it, at ${size.width} px`, async () => {
      const w = await table();
      for (const title of ["Old Tam", "Hesper Vane", "Reeve Finch", "Sabine Korr", "Tobben Lusk", "Maren Vosk", "Ilse Corrow", "Ferryman Doole"]) await newPage(w.dm, w.id, "person", title);
      const { context, page } = await open(size, `/c/${w.id}/people`, w.dm);
      try {
        await press(size, page.getByRole("link", { name: "New person", exact: true }));
        const cancel = page.getByRole("button", { name: "Cancel", exact: true });
        const spot = await spotOf(cancel);
        await holdClock(page);
        await pressSpot(page, size, spot);
        const row = page.getByRole("main").getByRole("listitem");
        await row.nth(7).waitFor();
        const under = (await row.evaluateAll((rows) => (rows as unknown as Array<{ getBoundingClientRect(): { top: number; bottom: number } }>).map((el) => el.getBoundingClientRect()).map(({ top, bottom }) => [top, bottom] as const))).some(([top, bottom]) => top < spot.y && spot.y < bottom);
        assert.ok(under, "a row came up under the tap");
        await pressSpot(page, size, spot);
        await sleep(300);
        assert.equal(new URL(page.url()).pathname, `/c/${w.id}/people`);
      } finally {
        await context.close();
      }
    });

    test(`a second tap where Try again brought the list opens no page of it, at ${size.width} px`, async () => {
      const w = await table();
      for (const title of ["Heron Tower", "The Docks", "Old Mill"]) await newPage(w.dm, w.id, "place", title);
      const { context, page } = await open(size, `/c/${w.id}`, w.dm);
      try {
        const reads = (url: URL) => url.pathname === `/api/campaigns/${w.id}/pages`;
        const refuse = (route: Route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
        await page.route(reads, refuse);
        await page.goto(`${server.origin}/c/${w.id}/places`);
        const again = page.getByRole("button", { name: "Try again", exact: true });
        await again.waitFor();
        await page.unroute(reads, refuse);
        const at = page.url();
        const first = page.locator("main").getByRole("link", { name: /Heron Tower/ });
        await twice(page, again, () => first.waitFor(), first);
        assert.equal(page.url(), at);
        await pastDoubleTap(page);
        await pressSpot(page, size, await spotOf(first));
        await waitFor("the page", async () => page.url() !== at || null);
      } finally {
        await context.close();
      }
    });
  }
});

test("no page logged an error or a warning but the refused type's, page's and list's, and the reads cut off", () => {
  assert.ok(consoles.length > 0, "the suite watched its pages");
  // Chrome logs every answer of 400 or more as a failed resource, such as the type's, the page's and the list's that this suite refuses, and each read it cuts off, by its own address (`cutOff()`).
  const refused = [/^Failed to load resource: the server responded with a status of 507 \(Insufficient Storage\) \(\S+\/(?:type|pages)\)$/, /^Failed to load resource: the server responded with a status of 503 \(Service Unavailable\) \(\S+\/pages\?type=place\S*\)$/];
  for (const watch of consoles) {
    assert.deepEqual(watch.errors.filter((e) => !cutOffLines.has(e) && !refused.some((known) => known.test(e))), []);
    assert.deepEqual(watch.warnings, []);
  }
});
