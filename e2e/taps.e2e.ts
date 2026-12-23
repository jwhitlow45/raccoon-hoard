import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import sharp from "sharp";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, pastDoubleTap, sleep, startServer, waitFor, type Server } from "./harness.ts";

/**
 * Nothing moves under a finger (docs/design/ux-pass.md, section 5): a
 * second tap where the first one landed never reaches what an answer or a
 * step moved there. Each test aims both taps before the first, as a finger
 * does, and reads what the server was asked for. The audience picker's own
 * are in `sharing.e2e.ts`, and **Share again**'s in `whoKnows.e2e.ts`.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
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

async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** The middle of a control, once it is in view and takes a tap, for one that lands there whatever stands there by then. */
async function spotOf(target: Locator): Promise<{ x: number; y: number }> {
  await target.click({ trial: true });
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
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

/** A DM with a campaign of their own. */
async function table(): Promise<{ dm: TestAccount; id: string }> {
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  return { dm, id: (await newCampaign(server, dm, "Lanterns of Vel")).id };
}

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
  test("a double tap on the second held seat's Free this seat now, while the first one's step is open, frees no seat, on a phone", async () => {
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
      const frees = page.getByRole("button", { name: "Free this seat now", exact: true });
      await press(PHONE, frees.first());
      await page.getByRole("button", { name: "Free seat", exact: true }).waitFor();
      const spot = await spotOf(frees.nth(1));
      const step = page.getByText(/^Free .*'s seat now\? /);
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
        const at = await places();
        const kinds = await type.locator("option").evaluateAll((options: Array<{ value: string }>) => options.map((o) => o.value));
        assert.ok(kinds.length > 5);
        for (const kind of [...kinds, "person"]) {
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

  test("a tap where Reveal… the real name stood, just after Remove alias opened its step there, shows no one the real name, on a phone", async () => {
    const w = await table();
    const made = await newPage(w.dm, w.id, "person", "Mira Vell");
    await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/properties`, { alias: "The Harbormaster" });
    await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" });
    const { context, page, asked } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const remove = page.getByRole("button", { name: "Remove alias", exact: true });
      await remove.waitFor();
      await page.getByText(/any text to edit it/).waitFor();
      const first = await spotOf(remove);
      const second = await spotOf(page.getByRole("button", { name: "Reveal… the real name", exact: true }));
      assert.deepEqual(await spotOf(remove), first, "both are in view at once");
      await holdClock(page);
      await pressSpot(page, PHONE, first);
      await page.getByRole("group", { name: "Remove alias" }).waitFor();
      await pressSpot(page, PHONE, second);
      await sleep(300);
      assert.deepEqual(asked, []);
      assert.equal(await page.getByRole("dialog").count(), 0);
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from page_true_values where page_id = $1 and part = 'title'", [made.id]);
      assert.equal(rows[0]!.n, 1, "the alias stands");
    } finally {
      await context.close();
    }
  });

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
      await press(PHONE, page.getByRole("button", { name: "Add a cover", exact: true }));
      const sheet = page.getByRole("dialog");
      const spot = await spotOf(sheet.getByRole("listitem").getByRole("button").first());
      await holdClock(page);
      await pressSpot(page, PHONE, spot);
      const save = sheet.getByRole("button", { name: "Save", exact: true });
      await save.waitFor();
      const box = (await save.boundingBox())!;
      assert.ok(spot.x > box.x && spot.x < box.x + box.width && spot.y > box.y && spot.y < box.y + box.height, `Save came up where the picture was (${JSON.stringify({ spot, box })})`);
      await pressSpot(page, PHONE, spot);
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

test("a double tap on Cancel in the cover's sheet closes it and reaches nothing behind it, on a phone", async () => {
  const w = await table();
  const made = await newPage(w.dm, w.id, "person", "Mira Vell");
  const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
  try {
    await press(PHONE, page.getByRole("button", { name: "Page actions" }));
    await press(PHONE, page.getByRole("button", { name: "Add a cover", exact: true }));
    const sheet = page.getByRole("dialog");
    const spot = await spotOf(sheet.getByRole("button", { name: "Cancel", exact: true }));
    type Win = { behind: number; document: { addEventListener(type: string, run: (e: { target: { closest(name: string): unknown } }) => void, capture: boolean): void } };
    await page.evaluate(() => {
      const win = globalThis as unknown as Win;
      win.behind = 0;
      win.document.addEventListener("click", (e) => void (e.target.closest("dialog") === null && win.behind++), true);
    });
    await holdClock(page);
    await pressSpot(page, PHONE, spot);
    await sheet.waitFor({ state: "hidden" });
    await pressSpot(page, PHONE, spot);
    await sleep(200);
    assert.equal(await page.evaluate(() => (globalThis as unknown as Win).behind), 0);
  } finally {
    await context.close();
  }
});

test("no page logged an error or a warning", () => {
  assert.ok(consoles.length > 0, "the suite watched its pages");
  for (const watch of consoles) {
    assert.deepEqual(watch.errors, []);
    assert.deepEqual(watch.warnings, []);
  }
});
