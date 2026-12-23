import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page, WebSocketRoute } from "playwright-core";
import { CLOSE, LIVE_VERSION } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { LIVE_WORDS } from "../client/lib/liveWords.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * The live connection in the browser (docs/design/m5-coediting.md,
 * sections 5.1 and 8, Appendix C, section 12's The connection row): a
 * campaign page opens its socket on its own origin and the server welcomes
 * it, and the banner's states, each at 390 and 1,280 px, with the server
 * stood in for by a route so the test decides how each socket ends: a lost
 * connection for a writer and for a reader, live editing stopped by `4003`
 * with **Reload**, and a new version's `4005` while a change waits to be
 * saved, after which the page reloads once. Then the question after tries
 * that never opened: no preview's header, even while the tab previews, and
 * the banner naming whose cap refuses the tab's sockets.
 */

const PHONE = { width: 390, height: 844, phone: true } as const;
const LAPTOP = { width: 1280, height: 800, phone: false } as const;
type Size = typeof PHONE | typeof LAPTOP;

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
const consoles: ConsoleWatch[] = [];

let db: pg.Pool;

before(async () => {
  db = new pg.Pool({ connectionString: DATABASE_URL });
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await server?.stop();
  await db?.end();
});

async function storedBody(pageId: string): Promise<unknown> {
  return (await db.query<{ body: unknown }>("select body from pages where id = $1", [pageId])).rows[0]?.body;
}

async function open(size: Size, account: TestAccount, route?: (ws: WebSocketRoute) => void): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  if (route) await page.routeWebSocket(/\/api\/campaigns\/[^/]+\/live$/, route);
  return { context, page };
}

async function go(page: Page, path: string): Promise<void> {
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `live-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function newPage(account: TestAccount, campaignId: string, title: string): Promise<string> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ type: "lore", title }),
  });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}`);
  return ((await res.json()) as { page: { id: string } }).page.id;
}

/**
 * A stand-in server: `answer` says, for the `n`th hello, whether to welcome
 * it and how to close the socket after, if at all.
 */
function standIn(answer: (n: number) => { welcome: boolean; close?: number }): { route: (ws: WebSocketRoute) => void; hellos: () => number; latest: () => WebSocketRoute | null } {
  let hellos = 0;
  let latest: WebSocketRoute | null = null;
  return {
    hellos: () => hellos,
    latest: () => latest,
    route: (ws) => {
      latest = ws;
      ws.onMessage((message) => {
        const msg = JSON.parse(String(message)) as { t: string };
        if (msg.t === "ping") ws.send(JSON.stringify({ t: "pong" }));
        if (msg.t !== "hello") return;
        const next = answer(++hellos);
        if (next.welcome) ws.send(JSON.stringify({ t: "welcome", v: LIVE_VERSION, member: "00000000-0000-4000-8000-000000000000", name: "Bree", color: 2 }));
        if (next.close !== undefined) ws.close({ code: next.close });
      });
    },
  };
}

const banner = (page: Page) => page.getByRole("status", { name: "Connection" });

describe("the live connection", () => {
  test("a campaign page opens its socket on its own origin, says hello and is welcomed, and closes it 1000 as the campaign's screens go", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(LAPTOP, dm);
    try {
      const socket = page.waitForEvent("websocket");
      const sent: string[] = [];
      const received: string[] = [];
      page.on("websocket", (ws) => {
        ws.on("framesent", (f) => sent.push(String(f.payload)));
        ws.on("framereceived", (f) => received.push(String(f.payload)));
      });
      await go(page, `/c/${campaign.id}/lore`);
      const ws = await socket;
      assert.equal(ws.url(), `${server.origin.replace(/^http/, "ws")}/api/campaigns/${campaign.id}/live`);
      await waitFor("the welcome", () => received.some((r) => (JSON.parse(r) as { t: string }).t === "welcome"));
      const hello = JSON.parse(sent[0]!) as Record<string, unknown>;
      assert.equal(hello.t, "hello");
      assert.equal(hello.v, LIVE_VERSION);
      assert.equal(hello.session, await sessionOf(dm));
      const welcome = JSON.parse(received.find((r) => (JSON.parse(r) as { t: string }).t === "welcome")!) as Record<string, unknown>;
      assert.equal(welcome.name, "Bree");
      assert.equal(await banner(page).count(), 0, "no banner while connected");
      const closed = ws.waitForEvent("close");
      await page.getByRole("link", { name: "Your campaigns" }).first().click();
      await closed;
    } finally {
      await context.close();
    }
  });

  test("a campaign the account cannot open opens no socket", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("other"), displayName: "Corin" });
    const campaign = await newCampaign(server, other, "Not Bree's");
    const { context, page } = await open(LAPTOP, dm);
    let sockets = 0;
    page.on("websocket", () => sockets++);
    try {
      await go(page, `/c/${campaign.id}/lore`);
      // The campaign's 404 screen, with its way back.
      await page.locator("main").getByRole("link", { name: "Your campaigns" }).waitFor();
      await page.waitForTimeout(1_000);
      assert.equal(sockets, 0);
    } finally {
      await context.close();
    }
  });
});

describe("the banner", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`a lost connection shows the writer's words and the reader's after 3 seconds, and goes when it is back, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const viewer = await signedUpAccount(server, { email: newAddress("viewer"), displayName: "Dana" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, viewer.email, "viewer");
      const page_ = await newPage(dm, campaign.id, "The Hidden Vault");
      for (const [account, words, name] of [
        [dm, LIVE_WORDS.lostWriter, "lost-writer"],
        [viewer, LIVE_WORDS.lostReader, "lost-reader"],
      ] as const) {
        let down = true;
        // The first socket is welcomed and then lost, and each after it fails at once, until `down` is cleared.
        const stand = standIn((n) => (n === 1 ? { welcome: true, close: CLOSE.internal } : down ? { welcome: false, close: CLOSE.internal } : { welcome: true }));
        const { context, page } = await open(size, account, stand.route);
        try {
          await go(page, `/c/${campaign.id}/pages/${page_}`);
          await banner(page).getByText(words).waitFor({ timeout: 10_000 });
          assert.ok(stand.hellos() >= 2, "it kept trying");
          assert.equal(await banner(page).getByRole("button").count(), 0, "no button while it reconnects");
          await layoutOk(page, size, name);
          down = false;
          await banner(page).waitFor({ state: "detached", timeout: 15_000 });
        } finally {
          await context.close();
        }
      }
    });

    test(`4003 stops live editing with Reload, and 4005 on a device that keeps no copy waits for the waiting change and then reloads once, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "The Hidden Vault");

      const stopped = standIn((n) => (n === 1 ? { welcome: true, close: CLOSE.violation } : { welcome: true }));
      const first = await open(size, dm, stopped.route);
      try {
        await go(first.page, `/c/${campaign.id}/pages/${made}`);
        await banner(first.page).getByText(LIVE_WORDS.stopped).waitFor();
        await first.page.waitForTimeout(1_000);
        assert.equal(stopped.hellos(), 1, "4003 never reconnects");
        await layoutOk(first.page, size, "stopped");
        await banner(first.page).getByRole("button", { name: "Reload" }).click();
        await waitFor("the reload's socket", () => stopped.hellos() >= 2);
        await banner(first.page).waitFor({ state: "detached" });
      } finally {
        await first.context.close();
      }

      // The new version's close comes while a change is out, held here, on a device that keeps no copy, so the page
      // says it reloads once that is saved. A device that keeps it reloads at once (D-261223-107).
      const updated = standIn(() => ({ welcome: true }));
      const second = await open(size, dm, updated.route);
      let held = 0;
      try {
        await second.context.addInitScript(REFUSE_COPIES);
        await go(second.page, `/c/${campaign.id}/pages/${made}`);
        await waitFor("the first socket", () => updated.hellos() >= 1);
        await second.page.route("**/body", () => {
          held++;
        });
        await second.page.getByRole("textbox", { name: "Page text" }).click();
        await second.page.keyboard.type("Written before the update.");
        await waitFor("the save held", () => held >= 1, 20_000);
        updated.latest()!.close({ code: CLOSE.version });
        await banner(second.page).getByText(LIVE_WORDS.updating).waitFor();
        await layoutOk(second.page, size, "updating");
        assert.equal(updated.hellos(), 1, "4005 never reconnects before the reload");
        // Taking the route away lets the held save through.
        await second.page.unroute("**/body");
        await waitFor("the reloaded page's socket", () => updated.hellos() >= 2, 20_000);
        await second.page.getByRole("textbox", { name: "Page text" }).getByText("Written before the update.").waitFor();
        assert.equal(await banner(second.page).count(), 0);
      } finally {
        await second.context.close();
      }
    });
  }
});

/** A device out of room: every write of a page's copy throws, as a full or blocked storage does. */
const REFUSE_COPIES = `
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (String(key).startsWith("hoard.draft.") && !String(value).includes('"edits":null')) throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  };
`;

/** Opens a writer's page with a stand-in that welcomes every hello, and devices that keep copies or refuse them. */
async function updatingPage(refuse: boolean): Promise<{ context: BrowserContext; page: Page; stand: ReturnType<typeof standIn>; campaign: string; made: string }> {
  const dm = await signedUpAccount(server, { displayName: "Bree" });
  const campaign = await newCampaign(server, dm, "Lanterns of Vel");
  const made = await newPage(dm, campaign.id, "The Hidden Vault");
  const stand = standIn(() => ({ welcome: true }));
  const { context, page } = await open(LAPTOP, dm, stand.route);
  if (refuse) await context.addInitScript(REFUSE_COPIES);
  return { context, page, stand, campaign: campaign.id, made };
}

/** Waits for the page's editor to take typing, since text typed into it before then goes nowhere. */
async function editing(page: Page): Promise<void> {
  const text = page.getByRole("textbox", { name: "Page text" });
  await waitFor("the editor editable", async () => (await text.getAttribute("contenteditable")) === "true", 15_000);
}

const inert = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: { body: { inert: boolean } } }).document.body.inert);

describe("the reload after a new version's 4005", () => {
  test("a keystroke just before 4005 is kept through the reload and stored", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(false);
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).click();
      // One input event, and the close right behind it: before the copy's 300 ms and the save's pause.
      await page.keyboard.insertText("Typed just before the update.");
      stand.latest()!.close({ code: CLOSE.version });
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 30_000);
      // The device's copy carries the text through the reload, and the reloaded tab sends it. What the reloaded editor
      // then shows is milestone 3's opening, which races the copy's sender (docs/design/m5-coediting.md, As built).
      await waitFor("the text stored", async () => JSON.stringify(await storedBody(made)).includes("Typed just before the update."), 15_000);
    } finally {
      await context.close();
    }
  });

  test("with a device that keeps no copy the page freezes, waits for the save and then reloads with the text", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(true);
    const held: Array<{ continue: () => Promise<void> }> = [];
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/body", (route) => {
        held.push(route);
      });
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Kept nowhere but the server.");
      stand.latest()!.close({ code: CLOSE.version });
      await page.waitForTimeout(2_000);
      assert.equal(stand.hellos(), 1, "no reload while the save is out");
      assert.equal(await inert(page), true, "nothing takes typing while the page gets ready");
      await banner(page).getByText(LIVE_WORDS.updating).waitFor();
      await waitFor("the save asked for at once", () => held.length >= 1, 10_000);
      // Taking the route away lets the held saves through.
      await page.unroute("**/body");
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 30_000);
      await page.getByRole("textbox", { name: "Page text" }).getByText("Kept nowhere but the server.").waitFor({ timeout: 15_000 });
    } finally {
      await context.close();
    }
  });

  test("past 10 seconds the page takes typing again, and the next save reloads it", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(true);
    const held: Array<{ continue: () => Promise<void> }> = [];
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/body", (route) => {
        held.push(route);
      });
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("First words.");
      stand.latest()!.close({ code: CLOSE.version });
      await waitFor("the page frozen", async () => (await inert(page)) === true, 5_000);
      await waitFor("the page given back", async () => (await inert(page)) === false, 15_000);
      assert.equal(stand.hellos(), 1, "no reload while the save is out");
      // Taking the route away lets the held saves through.
      await page.unroute("**/body");
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 30_000);
      await page.getByRole("textbox", { name: "Page text" }).getByText("First words.").waitFor({ timeout: 15_000 });
    } finally {
      await context.close();
    }
  });

  test("a New page form with a name typed holds the reload until it is cleared", async () => {
    const { context, page, stand, campaign } = await updatingPage(false);
    try {
      await go(page, `/c/${campaign}/pages/new`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.getByLabel("Name").fill("Mira Vell");
      stand.latest()!.close({ code: CLOSE.version });
      await page.waitForTimeout(2_000);
      assert.equal(stand.hellos(), 1, "no reload while the form holds a name");
      await banner(page).getByText(LIVE_WORDS.typing).waitFor();
      await layoutOk(page, LAPTOP, "updating-typing");
      await page.getByLabel("Name").fill("");
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });

  test("a second 4005 right after its reload shows Reload instead of reloading again", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const created = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, created.id, "The Hidden Vault");
    const stand = standIn(() => ({ welcome: false, close: CLOSE.version }));
    for (const size of [PHONE, LAPTOP]) {
      const { context, page } = await open(size, dm, stand.route);
      const before = stand.hellos();
      try {
        await go(page, `/c/${created.id}/pages/${made}`);
        await waitFor("the reload's socket", () => stand.hellos() >= before + 2, 20_000);
        await page.waitForTimeout(3_000);
        assert.equal(stand.hellos(), before + 2, "one reload, then none");
        await banner(page).getByText(LIVE_WORDS.again).waitFor();
        await layoutOk(page, size, "updating-again");
        await banner(page).getByRole("button", { name: "Reload" }).waitFor();
      } finally {
        await context.close();
      }
    }
  });

  test("a save refused on a device that keeps no copy names the page, with Reload", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(true);
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/body", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_body" }) }));
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Refused and kept nowhere.");
      stand.latest()!.close({ code: CLOSE.version });
      await page.waitForTimeout(2_000);
      assert.equal(stand.hellos(), 1, "no reload while the text would be lost");
      await banner(page).getByText(LIVE_WORDS.lost(["The Hidden Vault"])).waitFor({ timeout: 15_000 });
      await layoutOk(page, LAPTOP, "updating-lost");
      assert.equal(await inert(page), false, "the text can still be copied");
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });
});

describe("the live pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a campaign's 404", () => {
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});

/** The question's GET of a campaign's live route, which no upgrade carries. */
function question(page: Page, campaignId: string) {
  return page.waitForRequest((req) => req.method() === "GET" && req.resourceType() === "fetch" && new URL(req.url()).pathname === `/api/campaigns/${campaignId}/live`, { timeout: 20_000 });
}

/** A browser's console errors, but for its own line for a resource that answered an error. */
const consoleErrors = (watch: ConsoleWatch) => watch.errors.filter((e) => !e.includes("Failed to load resource"));

describe("the question after tries that never opened", () => {
  test("a tab that previews asks with no preview's header, and the real server answers 204", async () => {
    const dm = await signedUpAccount(server, { displayName: "Corin" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const made = await newPage(dm, campaign.id, "The Hidden Vault");
    // Upgrades reach the real server until the preview starts. After it, each fails before it opens, as a refused one does.
    let failing = false;
    let welcomes = 0;
    const real: WebSocketRoute[] = [];
    const { context, page } = await open(LAPTOP, dm, async (ws) => {
      if (failing) {
        await ws.close({ code: 1006 });
        return;
      }
      const toServer = ws.connectToServer();
      real.push(toServer);
      toServer.onMessage((message) => {
        if ((JSON.parse(String(message)) as { t: string }).t === "welcome") welcomes++;
        ws.send(message);
      });
    });
    const watch = consoles.at(-1)!;
    const previewed: string[] = [];
    page.on("request", (req) => {
      const header = req.headers()[PREVIEW_HEADER];
      if (header !== undefined) previewed.push(new URL(req.url()).pathname);
    });
    try {
      await go(page, `/c/${campaign.id}/pages/${made}`);
      await waitFor("the real server's welcome", () => welcomes >= 1);
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByRole("button", { name: "Preview as…" }).click();
      await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: "Preview as Bree", exact: true }).click();
      const previewBanner = page.getByRole("region", { name: "Preview" });
      await previewBanner.waitFor();
      await waitFor("a read with the preview's header", () => previewed.length >= 1);
      failing = true;
      const asked = question(page, campaign.id);
      // The real socket goes, as a lost connection's does, and the tries after it never open.
      await real.at(-1)!.close();
      const req = await asked;
      assert.equal((await req.allHeaders())[PREVIEW_HEADER], undefined, "the question carries no preview's header");
      assert.equal((await req.response())?.status(), 204, "the real server answered that an upgrade would pass");
      assert.equal(await previewBanner.count(), 1, "the tab still previews");
      assert.ok(!previewed.some((path) => path.endsWith("/live")), "no question went with the header");
      assert.deepEqual(consoleErrors(watch), []);
      assert.deepEqual(watch.warnings, []);
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    test(`too_many_sockets names whose cap it is in the banner in place of reconnecting, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "The Hidden Vault");
      for (const [cap, words, name] of [
        ["session", LIVE_WORDS.tooManyTabs, "too-many-tabs"],
        ["address", LIVE_WORDS.tooManyPeople, "too-many-people"],
      ] as const) {
        // Every upgrade fails before it opens, and the question answers as the server's cap would.
        const { context, page } = await open(size, dm, async (ws) => {
          await ws.close({ code: 1006 });
        });
        const watch = consoles.at(-1)!;
        let asked = 0;
        await page.route(/\/api\/campaigns\/[^/]+\/live$/, (route) => {
          asked++;
          return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "too_many_sockets", cap }) });
        });
        try {
          await go(page, `/c/${campaign.id}/pages/${made}`);
          await banner(page).getByText(words).waitFor({ timeout: 10_000 });
          assert.equal(asked, 1, "one question");
          assert.equal(await banner(page).getByText(LIVE_WORDS.lostWriter).count(), 0, "in place of reconnecting");
          assert.equal(await banner(page).getByRole("button").count(), 0, "no button");
          await layoutOk(page, size, name);
          assert.deepEqual(consoleErrors(watch), []);
          assert.deepEqual(watch.warnings, []);
        } finally {
          await context.close();
        }
      }
    });
  }
});
