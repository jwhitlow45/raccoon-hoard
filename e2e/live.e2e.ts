import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Route, WebSocketRoute } from "playwright-core";
import { CLOSE, LIVE_VERSION, RELOAD_SETTLE_MS, RELOAD_STUCK_MS } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { LIVE_WORDS } from "../client/lib/liveWords.ts";
import { SECRET_WORDS } from "../client/lib/secretWords.ts";
import { clearLoopbackLimits, newAddress, pageHeaders, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, invitePanel, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, openLine, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";
import { setLook } from "./lookScreens.ts";

/**
 * The live connection in the browser (docs/design/m5-coediting.md,
 * sections 5.1 and 8, Appendix C, section 12's The connection row): a
 * campaign page opens its socket on its own origin and the server welcomes
 * it, and the banner's states, each at 390 and 1,280 px, with the server
 * stood in for by a route so the test decides how each socket ends: a lost
 * connection for a writer and for a reader, live editing stopped by `4003`
 * with **Reload**, and a new version's `4005`, after which the page goes
 * on saving and never reloads by itself. Then **Reload**: in a preview,
 * with nothing open, right after a keystroke, with a save that can't land,
 * with text whose page turned read only under it and whose last save
 * failed, shown, or left before that answer, which asks only when the
 * device refused to keep the page's copy, a closed editor's text that
 * waits for the device's storage after its last save was refused, a
 * changed form field or a refused title, a real name that its tab alone
 * has, after which the browser asks nothing of its own, an invite on
 * screen or its role chosen, an invite still on its way, a dialog opened
 * while it runs, while Hoard can't be reached, pressed in the banner or in its question, which
 * gives the focus back to the banner's **Reload**, with its question closed
 * while the index is asked again, with its banner leaving the screen, and
 * with a reload that never finishes. Then a copy another tab took before
 * the closing editor's last write: **Reload** asks for the tab's
 * deletions and the text with them, and the words over text whose page
 * turned read only under it don't say the device keeps it. Then
 * **Reload** where another sign-in stopped the screen: the banner goes
 * with the page, so one **Reload** stands, which asks while a change is
 * still on its way. Then the question after tries that never opened: no
 * preview's header, even while the tab previews, and the banner naming
 * whose cap refuses the tab's sockets.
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

    test(`4003 stops live editing with Reload, and 4005 says Hoard was updated with Reload while the page goes on saving, at ${size.width} px`, async () => {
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
        // Nothing is open, so Reload asks nothing.
        await banner(first.page).getByRole("button", { name: "Reload" }).click();
        await waitFor("the reload's socket", () => stopped.hellos() >= 2);
        await banner(first.page).waitFor({ state: "detached" });
      } finally {
        await first.context.close();
      }

      // After the new version's close nothing on the page changes but the banner: typing goes on and saves over HTTP.
      const updated = standIn(() => ({ welcome: true }));
      const second = await open(size, dm, updated.route);
      try {
        await go(second.page, `/c/${campaign.id}/pages/${made}`);
        await waitFor("the first socket", () => updated.hellos() >= 1);
        await editing(second.page);
        updated.latest()!.close({ code: CLOSE.version });
        await banner(second.page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
        await banner(second.page).getByRole("button", { name: "Reload" }).waitFor();
        await layoutOk(second.page, size, "updated");
        await second.page.getByRole("textbox", { name: "Page text" }).click();
        await second.page.keyboard.type("Written after the update.");
        await waitFor("the text stored", async () => JSON.stringify(await storedBody(made)).includes("Written after the update."), 20_000);
        await second.page.waitForTimeout(1_000);
        assert.equal(updated.hellos(), 1, "4005 never reconnects, and the tab never reloads by itself");
      } finally {
        await second.context.close();
      }
    });
  }
});

/** Opens a writer's page with a stand-in that welcomes every hello. */
async function updatingPage(size: Size = LAPTOP): Promise<{ context: BrowserContext; page: Page; stand: ReturnType<typeof standIn>; campaign: string; made: string; dm: TestAccount }> {
  const dm = await signedUpAccount(server, { displayName: "Bree" });
  const campaign = await newCampaign(server, dm, "Lanterns of Vel");
  const made = await newPage(dm, campaign.id, "The Hidden Vault");
  const stand = standIn(() => ({ welcome: true }));
  const { context, page } = await open(size, dm, stand.route);
  return { context, page, stand, campaign: campaign.id, made, dm };
}

/** Waits for the page's editor to take typing, since text typed into it before then goes nowhere. */
async function editing(page: Page): Promise<void> {
  const text = page.getByRole("textbox", { name: "Page text" });
  await waitFor("the editor editable", async () => (await text.getAttribute("contenteditable")) === "true", 15_000);
}

/** When the tab began to reload, by the main frame's navigation, and the body saves answered before it. */
function reloadWatch(page: Page): { reloadedAt: () => number | null; storedBefore: () => number } {
  let reloadedAt: number | null = null;
  let stored = 0;
  page.on("response", (res) => {
    if (reloadedAt === null && res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/body") && res.status() === 200) stored++;
  });
  page.on("request", (req) => {
    if (reloadedAt === null && req.isNavigationRequest() && req.frame() === page.mainFrame()) reloadedAt = Date.now();
  });
  return { reloadedAt: () => reloadedAt, storedBefore: () => stored };
}

const reloadQuestion = (page: Page) => page.getByRole("dialog", { name: LIVE_WORDS.unsaved });

/** The middle of a control, once it is in view and takes a tap, where a finger's second tap lands whatever stands there by then. */
async function spotOf(target: Locator): Promise<{ x: number; y: number }> {
  await target.click({ trial: true });
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

type Behind = { behind: number; document: { addEventListener(type: string, run: (e: { target: { closest(name: string): unknown } }) => void, capture: boolean): void } };

/** Counts from now on the clicks that reach the page outside any dialog, and answers how to read the count. */
async function clicksBehind(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const win = globalThis as unknown as Behind;
    win.behind = 0;
    win.document.addEventListener("click", (e) => void (e.target.closest("dialog") === null && win.behind++), true);
  });
  return () => page.evaluate(() => (globalThis as unknown as Behind).behind);
}

/** The zoom the page draws its app at, which the account's interface size sets. */
function rootZoom(page: Page): Promise<string> {
  return page.evaluate(() => {
    const w = globalThis as unknown as { document: { getElementById(id: string): unknown }; getComputedStyle(el: unknown): { zoom: string } };
    return w.getComputedStyle(w.document.getElementById("root")).zoom;
  });
}

/** Holds every body save until `answer()`, which answers those held and every later one with its status and body. */
async function savesHeld(page: Page): Promise<{ held: () => number; answer: (status: number, body: object) => Promise<void> }> {
  const waiting: Route[] = [];
  let answer: { status: number; body: string } | null = null;
  await page.route("**/body", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (answer === null) return void waiting.push(route);
    return route.fulfill({ status: answer.status, contentType: "application/json", body: answer.body });
  });
  return {
    held: () => waiting.length,
    answer: async (status, body) => {
      const given = { status, body: JSON.stringify(body) };
      answer = given;
      await Promise.all(waiting.splice(0).map((route) => route.fulfill({ status: given.status, contentType: "application/json", body: given.body })));
    },
  };
}

/** Moves within the app, as a link does, so what the tab holds in memory stays. */
async function goWithin(page: Page, to: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, to);
}

/**
 * Text typed into the open page, after a `4005`, as the page's next read
 * finds it in the trash, on a tab whose clock was installed before it
 * loaded. The clock is held from the typing on, as e2e/copies.e2e.ts holds
 * it, so the copy, where the device keeps one, takes the words, and no
 * save goes before the read: a save out holds the read back. The clock is
 * still held, and any save the closing editor sends is held by the route.
 */
async function trashedUnderTyping(page: Page, stand: ReturnType<typeof standIn>, dm: TestAccount, made: string, copyKept: boolean): Promise<Awaited<ReturnType<typeof savesHeld>>> {
  const saves = await savesHeld(page);
  await editing(page);
  // Before the clock is held, so no timer of the socket's fires in the jump: after `4005` it has none.
  stand.latest()!.close({ code: CLOSE.version });
  await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.getByRole("textbox", { name: "Page text" }).click();
  await page.keyboard.insertText("Typed before the trash.");
  await page.clock.runFor(400);
  if (copyKept) await waitFor("the copy", () => deviceHolds(page, "Typed before the trash."));
  assert.equal(saves.held(), 0, "no save went yet");
  await db.query("update pages set trashed_at = now(), trashed_by = (select id from users where email = $2) where id = $1", [made, dm.email]);
  // The tab shown again reads the open page again.
  await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("Bree moved this page to the trash while you were writing. Restore it to keep your changes.").waitFor();
  return saves;
}

/**
 * Runs the tab's clock past the closing editor's 10 seconds for its last
 * save, so its closing ends with no answer, neither stored nor refused.
 * Then the server's refusal of a save on a page in the trash answers
 * whatever save went, which leaves the page's store nothing to send again,
 * so only the editor's text can count, and the clock runs again.
 */
async function closingUnanswered(page: Page, saves: Awaited<ReturnType<typeof savesHeld>>): Promise<void> {
  await page.clock.runFor(11_000);
  await saves.answer(409, { error: "page_in_trash" });
  await page.clock.runFor(1_000);
  await page.clock.resume();
  await sleep(ANSWER_REACHES_MS);
}

/** Long enough for an answer just given to reach the closing editor, a task or two later. */
const ANSWER_REACHES_MS = 1_500;

/** A device out of room for the page's copy: every write of the copy's edits throws, as e2e/copies.e2e.ts has it. */
const REFUSES_COPIES = `
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (String(key).startsWith("hoard.draft.") && !String(value).includes('"edits":null')) throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  };
`;

/** A device whose copies' writes throw while the test says it is out of room, as e2e/copies.e2e.ts has it. */
const REFUSES_WHEN_FULL = `
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (String(key).startsWith("hoard.draft.") && globalThis.deviceIsFull) throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  };
`;

/** Whether a copy kept on this device holds `words`. */
async function deviceHolds(page: Page, words: string): Promise<boolean> {
  return page.evaluate((words) => {
    const storage = (globalThis as unknown as { localStorage: { length: number; key(i: number): string | null; getItem(key: string): string | null } }).localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith("hoard.draft.") && (storage.getItem(key) ?? "").includes(words)) return true;
    }
    return false;
  }, words);
}

/**
 * Another tab of the device takes the page and its copy, as its **Edit
 * here** does: the record names that tab as its holder from now on, so
 * this tab's next write of the copy finds it taken and writes nothing.
 */
async function copyTakenElsewhere(page: Page, pageId: string): Promise<void> {
  await page.evaluate((pageId) => {
    const storage = (globalThis as unknown as { localStorage: { length: number; key(i: number): string | null; getItem(key: string): string | null; setItem(key: string, value: string): void } }).localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith("hoard.draft.") || !key.endsWith(`.${pageId}`)) continue;
      storage.setItem(key, JSON.stringify({ ...JSON.parse(storage.getItem(key) ?? "{}"), holder: "another-tab" }));
      return;
    }
    throw new Error("no copy of the page on the device");
  }, pageId);
}

/** Another tab that took the page's copy writes `next` into its body in place of `was`, under a new stamp, as its editor's copy does. */
async function otherTabWrote(page: Page, pageId: string, was: string, next: string): Promise<void> {
  await page.evaluate(
    ({ pageId, was, next, stamp }) => {
      const storage = (globalThis as unknown as { localStorage: { length: number; key(i: number): string | null; getItem(key: string): string | null; setItem(key: string, value: string): void } }).localStorage;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith("hoard.draft.") || !key.endsWith(`.${pageId}`)) continue;
        const raw = storage.getItem(key) ?? "";
        if (!raw.includes(was)) throw new Error("the copy holds other words");
        const record = JSON.parse(raw.split(was).join(next)) as { edits: object };
        storage.setItem(key, JSON.stringify({ ...record, edits: { ...record.edits, stamp } }));
        return;
      }
      throw new Error("no copy of the page on the device");
    },
    { pageId, was, next, stamp: randomUUID() },
  );
}

/** Stores the page's body with one secret in it, as the DM's save does, and answers the secret's ID. */
async function secretStored(account: TestAccount, campaignId: string, pageId: string): Promise<string> {
  const id = randomUUID();
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask at dawn." }] }, { type: "secret", attrs: { id }, content: [{ type: "paragraph", content: [{ type: "text", text: "The vault opens at dusk." }] }] }] };
  const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [pageId]);
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages/${pageId}/body`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ baseRev: rows[0]!.body_rev, saveId: randomUUID(), doc, newLinks: {} }),
  });
  if (res.status !== 200) throw new Error(`the body save answered ${res.status}`);
  return id;
}

describe("Reload after a new version's 4005", () => {
  // Each part of the file starts with the address's slow limits cleared: its sign-ups pass the 30 invites an hour one
  // address may redeem (REDEEM_IP).
  before(() => clearLoopbackLimits());
  test("in a preview the banner says a reload ends it, and Reload ends it", async () => {
    const dm = await signedUpAccount(server, { displayName: "Corin" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const made = await newPage(dm, campaign.id, "The Hidden Vault");
    const stand = standIn(() => ({ welcome: true }));
    const { context, page } = await open(LAPTOP, dm, stand.route);
    try {
      await go(page, `/c/${campaign.id}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByRole("button", { name: "Preview as" }).click();
      await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: "Preview as Bree", exact: true }).click();
      const previewBanner = page.getByRole("region", { name: "Preview" });
      await previewBanner.waitFor();
      // A preview starts the campaign's screens again from their own reads, its socket too, which the 4005 must reach.
      await waitFor("the preview's socket", () => stand.hellos() >= 2);
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.previewEnds}`, { exact: true }).waitFor();
      await layoutOk(page, LAPTOP, "updated-preview");
      await page.waitForTimeout(1_000);
      assert.equal(await previewBanner.count(), 1, "the tab still previews until Reload");
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reload's socket", () => stand.hellos() >= 3, 20_000);
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      assert.equal(await previewBanner.count(), 0, "the reload ended the preview");
    } finally {
      await context.close();
    }
  });

  test("a press with nothing open reloads without waiting out the saves' moment, asking nothing", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      const watch = reloadWatch(page);
      const pressed = Date.now();
      await banner(page).getByRole("button", { name: "Reload" }).click();
      const at = await waitFor("the reload", () => watch.reloadedAt(), 10_000);
      assert.ok(at - pressed < RELOAD_SETTLE_MS, `reloaded ${at - pressed} ms after the press`);
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });

  test("a press right after a keystroke stores the text first and reloads, asking nothing", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
      const watch = reloadWatch(page);
      await page.getByRole("textbox", { name: "Page text" }).click();
      // One input event and the press right behind it: before the save's pause.
      await page.keyboard.insertText("Typed just before Reload.");
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reload", () => watch.reloadedAt(), 10_000);
      assert.ok(watch.storedBefore() >= 1, "the text was stored before the reload");
      assert.ok(JSON.stringify(await storedBody(made)).includes("Typed just before Reload."));
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
      await page.getByRole("textbox", { name: "Page text" }).getByText("Typed just before Reload.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("a press with a save that can't land asks, and Keep editing leaves everything as it was", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      // Every body save is held here and never answered.
      await page.route("**/body", () => undefined);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      const text = page.getByRole("textbox", { name: "Page text" });
      await text.click();
      await page.keyboard.insertText("Not stored yet.");
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await layoutOk(page, LAPTOP, "reload-question");
      await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).click();
      await reloadQuestion(page).waitFor({ state: "detached" });
      assert.equal(stand.hellos(), 1, "no reload");
      await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
      assert.ok(await banner(page).getByRole("button", { name: "Reload" }).isVisible());
      await text.getByText("Not stored yet.").waitFor();
      assert.equal(await text.getAttribute("contenteditable"), "true", "the editor still takes typing");
      await text.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" Still typing.");
      await text.getByText("Not stored yet. Still typing.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("a press asks while a page that turned read only under typing shows the text its last save failed to store, with no refusal", async () => {
    const { context, page, stand, campaign, made, dm } = await updatingPage();
    try {
      await page.clock.install();
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      const saves = await trashedUnderTyping(page, stand, dm, made, true);
      // An answer that never came is no refusal: the editor that stays on screen keeps the text stopped all the same.
      await closingUnanswered(page, saves);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).click();
      await reloadQuestion(page).waitFor({ state: "detached" });
      assert.equal(stand.hellos(), 1, "no reload");
      await page.getByRole("textbox", { name: "Page text" }).getByText("Typed before the trash.").waitFor();
    } finally {
      await context.close();
    }
  });

  for (const refuses of [true, false]) {
    test(refuses ? "a press asks for that text when the page was left before its last save failed, on a device that refused to keep it" : "a press asks nothing for that text when the device's copy of the page holds it, and the reload leaves it there", async () => {
      const { context, page, stand, campaign, made, dm } = await updatingPage();
      try {
        if (refuses) await page.addInitScript(REFUSES_COPIES);
        await page.clock.install();
        await go(page, `/c/${campaign}/pages/${made}`);
        await waitFor("the first socket", () => stand.hellos() >= 1);
        const saves = await trashedUnderTyping(page, stand, dm, made, !refuses);
        await goWithin(page, `/c/${campaign}`);
        await waitFor("the page closed", async () => (await page.getByRole("textbox", { name: "Page text" }).count()) === 0);
        await closingUnanswered(page, saves);
        assert.equal(await deviceHolds(page, "Typed before the trash."), !refuses);
        const watch = reloadWatch(page);
        await banner(page).getByRole("button", { name: "Reload" }).click();
        if (refuses) {
          await reloadQuestion(page).waitFor({ timeout: 10_000 });
          await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).click();
          await reloadQuestion(page).waitFor({ state: "detached" });
          assert.equal(stand.hellos(), 1, "no reload");
        } else {
          await waitFor("the reload", () => watch.reloadedAt(), 10_000);
          await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
          assert.equal(await reloadQuestion(page).count(), 0);
          assert.ok(await deviceHolds(page, "Typed before the trash."), "the device still holds the words");
        }
      } finally {
        await context.close();
      }
    });
  }

  test("a press asks while a closed editor's text waits for the device's storage to keep it, after its last save was refused", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      const saves = await savesHeld(page);
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Waiting for the device.");
      // The copy records a save as it goes, so the device's storage is taken only once the save is out.
      await waitFor("the save held", () => saves.held() >= 1);
      // From here on it is held, as by another tab's long write, so the page's copy never closes.
      await page.evaluate(() => {
        const w = globalThis as unknown as { navigator: { locks: { request(name: string, take: () => Promise<void>): Promise<void> } }; storageHeld?: boolean };
        void w.navigator.locks.request("hoard.storage", () => {
          w.storageHeld = true;
          return new Promise<void>(() => undefined);
        });
      });
      await waitFor("the storage held", () => page.evaluate(() => (globalThis as unknown as { storageHeld?: boolean }).storageHeld === true));
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
      await goWithin(page, `/c/${campaign}`);
      await waitFor("the page closed", async () => (await page.getByRole("textbox", { name: "Page text" }).count()) === 0);
      // The refusal ends the count of the save itself. The text is kept only once the copy closes.
      await saves.answer(400, { error: "bad_request" });
      await sleep(ANSWER_REACHES_MS);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).click();
      await reloadQuestion(page).waitFor({ state: "detached" });
      assert.equal(stand.hellos(), 1, "no reload");
    } finally {
      await context.close();
    }
  });

  test("a press with a changed form field asks, and Reload in the question reloads", async () => {
    const { context, page, stand, campaign } = await updatingPage(PHONE);
    try {
      await go(page, `/c/${campaign}/pages/new`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.getByLabel("Name").fill("Mira Vell");
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await layoutOk(page, PHONE, "reload-question");
      await reloadQuestion(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });

  test("the question holds back a press that comes with it, as every dialog over the page does, so a double tap's second can't reload", async () => {
    const { context, page, stand, campaign } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/new`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.getByLabel("Name").fill("Mira Vell");
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByRole("button", { name: "Reload" }).waitFor();
      // Every press from here on is made at one moment, as a double tap's two nearly are.
      await holdClock(page);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      const again = reloadQuestion(page).getByRole("button", { name: "Reload" });
      await again.click();
      // A press that counted would mark the question busy at once, and reload once the index answered.
      assert.equal(await again.getAttribute("aria-busy"), null, "the press did nothing");
      await sleep(1_500);
      assert.ok(await reloadQuestion(page).isVisible(), "the question stays");
      assert.equal(stand.hellos(), 1, "no reload");
      await pastDoubleTap(page);
      await page.clock.resume();
      await reloadQuestion(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });

  test("a second tap where each of the banner's buttons stood lands on nothing that acts, on a phone", async () => {
    const { context, page, stand, campaign } = await updatingPage(PHONE);
    try {
      await go(page, `/c/${campaign}/pages/new`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.getByLabel("Name").fill("Mira Vell");
      stand.latest()!.close({ code: CLOSE.version });
      const reload = banner(page).getByRole("button", { name: "Reload" });
      await reload.waitFor();
      const behind = await clicksBehind(page);
      // Each pair of taps is made at one moment, as a double tap's two nearly are.
      await holdClock(page);
      // The banner's Reload opens the question, whose backdrop then lies where the finger is and takes no press yet.
      const atReload = await spotOf(reload);
      await page.touchscreen.tap(atReload.x, atReload.y);
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await page.touchscreen.tap(atReload.x, atReload.y);
      await sleep(200);
      assert.ok(await reloadQuestion(page).isVisible(), "the question stays");
      await pastDoubleTap(page);
      // Keep editing closes it, and the page behind takes no press where it stood for a moment.
      const atKeep = await spotOf(reloadQuestion(page).getByRole("button", { name: "Keep editing" }));
      let before = await behind();
      await page.touchscreen.tap(atKeep.x, atKeep.y);
      await reloadQuestion(page).waitFor({ state: "detached" });
      await page.touchscreen.tap(atKeep.x, atKeep.y);
      await sleep(200);
      assert.equal(await behind(), before, "the page behind Keep editing took no tap");
      await pastDoubleTap(page);
      // The question's own Reload, which can't reach Hoard, closes it the same way.
      await page.touchscreen.tap(atReload.x, atReload.y);
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await pastDoubleTap(page);
      await page.route(`${server.origin}/`, (route) => route.abort("internetdisconnected"));
      const atAgain = await spotOf(reloadQuestion(page).getByRole("button", { name: "Reload" }));
      before = await behind();
      await page.touchscreen.tap(atAgain.x, atAgain.y);
      await reloadQuestion(page).waitFor({ state: "detached", timeout: 15_000 });
      await page.touchscreen.tap(atAgain.x, atAgain.y);
      await sleep(200);
      assert.equal(await behind(), before, "the page behind the question's Reload took no tap");
      assert.equal(stand.hellos(), 1, "no reload");
      assert.equal(await page.getByLabel("Name").inputValue(), "Mira Vell");
    } finally {
      await context.close();
    }
  });

  test("a press while the phone's bar holds a link's address asks, and Keep editing gives the address back where it was typed", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(PHONE);
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).tap();
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await bar.getByRole("button", { name: "Link", exact: true }).tap();
      const address = page.getByPlaceholder("https://");
      await address.fill("example.com/vault");
      stand.latest()!.close({ code: CLOSE.version });
      // As Safari presses a button: it takes no focus, which stays in the address.
      await banner(page).getByRole("button", { name: "Reload" }).evaluate((b) => (b as unknown as { click(): void }).click());
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      // Past the moment the bar waits before it asks where the focus went.
      await sleep(500);
      assert.equal(await bar.count(), 1, "the bar stays under the question");
      await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).click();
      await reloadQuestion(page).waitFor({ state: "detached" });
      await sleep(500);
      assert.equal(await address.inputValue(), "example.com/vault");
      assert.equal(stand.hellos(), 1, "no reload");
    } finally {
      await context.close();
    }
  });

  test("a tap on Reload that takes the focus keeps the phone's bar and the address in it through the wait, the question and an answer that Hoard can't be reached", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(PHONE);
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).tap();
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await bar.getByRole("button", { name: "Link", exact: true }).tap();
      const address = page.getByPlaceholder("https://");
      await address.fill("example.com/vault");
      stand.latest()!.close({ code: CLOSE.version });
      // The index answers only well past the moment the bar waits before it asks where the focus went.
      await page.route(`${server.origin}/`, async (route) => {
        await sleep(600);
        await route.continue();
      });
      const reload = banner(page).getByRole("button", { name: "Reload" });
      const focused = () => reload.evaluate((b) => b === (b.ownerDocument as unknown as { activeElement: unknown }).activeElement);
      // As Chrome on a phone presses a button: the tap takes the focus.
      await reload.tap();
      assert.equal(await focused(), true, "the tap took the focus");
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      assert.equal(await bar.count(), 1, "the bar stands under the question");
      // Past the half second the question holds presses back as it opens.
      await sleep(600);
      await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).tap();
      await reloadQuestion(page).waitFor({ state: "detached" });
      await sleep(500);
      assert.equal(await bar.count(), 1, "the bar stands after Keep editing");
      assert.equal(await address.inputValue(), "example.com/vault");
      await page.unroute(`${server.origin}/`);
      await page.route(`${server.origin}/`, async (route) => {
        await sleep(600);
        await route.abort("internetdisconnected");
      });
      await reload.tap();
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.unreachable}`, { exact: true }).waitFor({ timeout: 15_000 });
      await sleep(500);
      assert.equal(await bar.count(), 1, "the bar stands after Hoard could not be reached");
      assert.equal(await address.inputValue(), "example.com/vault");
      assert.equal(stand.hellos(), 1, "no reload");
    } finally {
      await context.close();
    }
  });

  test("Reload and its question keep a phone's bar that was down down", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(PHONE);
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/body", () => undefined);
      await editing(page);
      await page.getByRole("textbox", { name: "Page text" }).tap();
      await page.keyboard.insertText("Not stored yet.");
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await bar.waitFor();
      // The keyboard goes down: nothing on the page has the focus.
      await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { blur(): void } | null } }).document.activeElement?.blur());
      await bar.waitFor({ state: "detached" });
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByRole("button", { name: "Reload" }).tap();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await sleep(500);
      assert.equal(await bar.count(), 0, "no bar behind the question");
    } finally {
      await context.close();
    }
  });

  test("the banner and its question lay out on a phone at 85 and 130 percent, in both fonts", async () => {
    const { context, page, stand, campaign, dm } = await updatingPage(PHONE);
    try {
      for (const scale of [85, 130] as const) {
        for (const easyFont of [false, true]) {
          const look = `${scale}${easyFont ? "-easy" : ""}`;
          await setLook(server, dm, { scale, easyFont });
          const before = stand.hellos();
          await go(page, `/c/${campaign}/pages/new`);
          await waitFor(`the page's socket at ${look}`, () => stand.hellos() > before);
          await waitFor(`the look ${look}`, async () => (await rootZoom(page)) === String(scale / 100));
          stand.latest()!.close({ code: CLOSE.version });
          await banner(page).getByRole("button", { name: "Reload" }).waitFor();
          await layoutOk(page, PHONE, `banner-updated-${look}`);
          await page.getByLabel("Name").fill("Mira Vell");
          await banner(page).getByRole("button", { name: "Reload" }).click();
          await reloadQuestion(page).waitFor({ timeout: 10_000 });
          await layoutOk(page, PHONE, `reload-question-${look}`);
        }
      }
    } finally {
      await context.close();
    }
  });

  test("a press with a refused title asks, though the title's own field is no form the check reads", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/properties", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_body" }) }));
      stand.latest()!.close({ code: CLOSE.version });
      const title = page.getByRole("textbox", { name: "Title" });
      await title.fill("Saltmere Ruins");
      const refused = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith("/properties"));
      await title.press("Enter");
      assert.equal((await refused).status(), 400);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      assert.equal(stand.hellos(), 1);
      assert.equal(await title.inputValue(), "Saltmere Ruins", "the refused title still shows");
    } finally {
      await context.close();
    }
  });

  test("Reload asks once about a real name that its tab alone has, and the browser asks nothing after it (SAY-OPUS-8)", async () => {
    const { context, page, stand, campaign, made, dm } = await updatingPage();
    try {
      const aliased = await fetch(`${server.origin}/api/campaigns/${campaign}/pages/${made}/properties`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(dm) },
        body: JSON.stringify({ alias: "The Locked Door" }),
      });
      assert.equal(aliased.status, 200);
      // The page's first tab has its copy on the device, so this one keeps none.
      const first = await context.newPage();
      await go(first, `/c/${campaign}/pages/${made}`);
      await editing(first);
      await go(page, `/c/${campaign}/pages/${made}`);
      await page.getByText("This page is open for editing in another tab.", { exact: true }).waitFor();
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/properties", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_body" }) }));
      stand.latest()!.close({ code: CLOSE.version });
      const asked: string[] = [];
      page.on("dialog", (dialog) => {
        asked.push(dialog.type());
        void dialog.dismiss();
      });
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      await title.fill("Saltmere Ruins");
      const refused = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith("/properties"));
      await title.press("Enter");
      await refused;
      await page.evaluate(() => (globalThis as unknown as { location: { reload(): void } }).location.reload());
      await waitFor("the browser's own question", () => asked.length === 1);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await reloadQuestion(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
      assert.deepEqual(asked, ["beforeunload"]);
    } finally {
      await context.close();
    }
  });

  test("a press while Hoard can't be reached stays and says so, and the next press reloads", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      await page.route(`${server.origin}/`, (route) => route.abort("internetdisconnected"));
      await banner(page).getByRole("button", { name: "Reload" }).click();
      // The press's words come after the banner's own, which stay.
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.unreachable}`, { exact: true }).waitFor({ timeout: 15_000 });
      await layoutOk(page, LAPTOP, "reload-unreachable");
      await page.waitForTimeout(1_000);
      assert.equal(stand.hellos(), 1, "the page stays");
      assert.equal(await page.getByRole("textbox", { name: "Page text" }).getAttribute("contenteditable"), "true");
      await page.unroute(`${server.origin}/`);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });
});

describe("Reload's question and the reload itself", () => {
  // Each part of the file starts with the address's slow limits cleared: its sign-ups pass the 30 invites an hour one
  // address may redeem (REDEEM_IP).
  before(() => clearLoopbackLimits());
  test("an invite on Day one asks with its own sentence, and Members adds it to the changes, its role choice among them", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const stand = standIn(() => ({ welcome: true }));
    const { context, page } = await open(PHONE, dm, stand.route);
    try {
      await go(page, `/c/${campaign.id}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.getByRole("button", { name: "Make invite link" }).tap();
      await page.getByRole("button", { name: "Copy link" }).waitFor();
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByRole("button", { name: "Reload" }).tap();
      const invited = page.getByRole("dialog", { name: `${LIVE_WORDS.inviteShown} ${LIVE_WORDS.reloadAnyway}`, exact: true });
      await invited.waitFor({ timeout: 10_000 });
      await layoutOk(page, PHONE, "reload-invite");
      await invited.getByRole("button", { name: "Keep editing" }).tap();
      await invited.waitFor({ state: "detached" });
      assert.equal(stand.hellos(), 1, "no reload");
    } finally {
      await context.close();
    }

    const members = await open(LAPTOP, dm, stand.route);
    try {
      await go(members.page, `/c/${campaign.id}/members`);
      await waitFor("the Members page's socket", () => stand.hellos() >= 2);
      // The role alone, chosen by a radio that is a button, not an input, so no field check reads it.
      await members.page.getByRole("radiogroup", { name: "Join as" }).getByRole("radio", { name: "DM", exact: true }).click();
      stand.latest()!.close({ code: CLOSE.version });
      await banner(members.page).getByRole("button", { name: "Reload" }).click();
      const changed = members.page.getByRole("dialog", { name: LIVE_WORDS.unsaved, exact: true });
      await changed.waitFor({ timeout: 10_000 });
      await changed.getByRole("button", { name: "Keep editing" }).click();
      await changed.waitFor({ state: "detached" });
      await members.page.getByRole("button", { name: "Make invite" }).click();
      await members.page.getByLabel("Invite link", { exact: true }).waitFor();
      await banner(members.page).getByRole("button", { name: "Reload" }).click();
      const both = members.page.getByRole("dialog", { name: `${LIVE_WORDS.inviteShown} ${LIVE_WORDS.unsaved}`, exact: true });
      await both.waitFor({ timeout: 10_000 });
      await layoutOk(members.page, LAPTOP, "reload-invite-and-changes");
      assert.equal(stand.hellos(), 2);
    } finally {
      await members.context.close();
    }
  });

  test("an invite asks on Home too while the step that shows it is folded, since somebody joined before", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const stand = standIn(() => ({ welcome: true }));
    const { context, page } = await open(LAPTOP, dm, stand.route);
    try {
      await go(page, `/c/${campaign.id}/members`);
      await (await invitePanel(page)).getByRole("button", { name: "Make invite" }).click();
      await page.getByLabel("Invite link", { exact: true }).waitFor();
      await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: "Home", exact: true }).click();
      const step = page.getByRole("region", { name: "Step 1: Invite your players" });
      await step.waitFor();
      assert.equal(await step.getByRole("button").first().getAttribute("aria-expanded"), "false");
      await waitFor("the campaign's socket", () => stand.hellos() >= 1);
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByRole("button", { name: "Reload" }).click();
      const invited = page.getByRole("dialog", { name: `${LIVE_WORDS.inviteShown} ${LIVE_WORDS.reloadAnyway}`, exact: true });
      await invited.waitFor({ timeout: 10_000 });
      await invited.getByRole("button", { name: "Keep editing" }).click();
      await step.getByRole("button").first().click();
      await step.getByRole("button", { name: "Copy link", exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("an archived campaign's Home, which shows no invite, reloads without a question about the one made before", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const stand = standIn(() => ({ welcome: true }));
    const { context, page } = await open(LAPTOP, dm, stand.route);
    try {
      await go(page, `/c/${campaign.id}`);
      await page.getByRole("button", { name: "Make invite link" }).click();
      await page.getByRole("button", { name: "Copy link" }).waitFor();
      const archived = await fetch(`${server.origin}/api/campaigns/${campaign.id}/archive`, { method: "POST", headers: await pageHeaders(server, dm), body: "{}" });
      assert.equal(archived.status, 200);
      // By way of the list, since this tab keeps the invite and reads the campaign anew.
      await page.getByRole("button", { name: "Account: Bree", exact: true }).click();
      await page.getByRole("link", { name: "Your campaigns", exact: true }).click();
      await page.getByRole("link", { name: /Lanterns of Vel/ }).click();
      const step = page.getByRole("region", { name: "Step 1: Invite your players" });
      await step.getByText("Reopen the campaign to invite people.", { exact: true }).waitFor();
      await waitFor("the campaign's socket again", () => stand.hellos() >= 2);
      const watch = reloadWatch(page);
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reload", () => watch.reloadedAt(), 10_000);
    } finally {
      await context.close();
    }
  });

  test("an invite still on its way when Reload is pressed is waited for, and one that never answers asks", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const stand = standIn(() => ({ welcome: true }));
    for (const late of ["slow", "never"] as const) {
      // A campaign of its own each time, so Day one still offers its first invite.
      const campaign = await newCampaign(server, dm, `Lanterns of Vel ${late}`);
      const invites = `${server.origin}/api/campaigns/${campaign.id}/invites`;
      const { context, page } = await open(PHONE, dm, stand.route);
      try {
        const before = stand.hellos();
        await go(page, `/c/${campaign.id}`);
        await waitFor("the socket", () => stand.hellos() > before);
        let answer = (): void => undefined;
        await page.route(invites, (route) => {
          if (route.request().method() !== "POST") return void route.continue();
          answer = () => void route.continue().catch(() => undefined);
        });
        await page.getByRole("button", { name: "Make invite link" }).tap();
        stand.latest()!.close({ code: CLOSE.version });
        await banner(page).getByRole("button", { name: "Reload" }).tap();
        if (late === "slow") {
          // It answers within the press's moment for saves, so the press waits for it and then shows its link's sentence.
          await page.waitForTimeout(1_000);
          answer();
          const shown = page.getByRole("dialog", { name: `${LIVE_WORDS.inviteShown} ${LIVE_WORDS.reloadAnyway}`, exact: true });
          await shown.waitFor({ timeout: 15_000 });
        } else {
          const out = page.getByRole("dialog", { name: LIVE_WORDS.unsaved, exact: true });
          await out.waitFor({ timeout: 15_000 });
        }
        assert.equal(stand.hellos(), before + 1, `${late}: no reload`);
      } finally {
        await context.close();
      }
    }
  });

  test("a dialog opened while a press runs counts at the check, so the press asks", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(PHONE);
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      // The index answers only once the test says, so the press waits while the menu opens.
      let index = (): void => undefined;
      await page.route(`${server.origin}/`, (route) => {
        index = () => void route.continue().catch(() => undefined);
      });
      await banner(page).getByRole("button", { name: "Reload" }).tap();
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.reloading}`, { exact: true }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).waitFor();
      index();
      await reloadQuestion(page).waitFor({ timeout: 15_000 });
      assert.equal(stand.hellos(), 1, "no reload");
    } finally {
      await context.close();
    }
  });

  test("the question stays, busy, while the index is asked again, and Escape then cancels the press, so the index's answer reloads nothing", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/body", () => undefined);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Not stored yet.");
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      let index = (): void => undefined;
      await page.route(`${server.origin}/`, (route) => {
        index = () => void route.continue().catch(() => undefined);
      });
      const watch = reloadWatch(page);
      await reloadQuestion(page).getByRole("button", { name: "Reload" }).click();
      await page.waitForTimeout(500);
      assert.ok(await reloadQuestion(page).isVisible(), "the question stays while the index is asked again");
      assert.equal(await reloadQuestion(page).getByRole("button", { name: "Reload" }).getAttribute("aria-busy"), "true");
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.reloading}`, { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await reloadQuestion(page).waitFor({ state: "detached" });
      await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
      index();
      await page.waitForTimeout(1_500);
      assert.equal(watch.reloadedAt(), null, "the cancelled press reloads nothing");
      assert.equal(stand.hellos(), 1);
      await page.getByRole("textbox", { name: "Page text" }).getByText("Not stored yet.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("a press is cancelled as its banner leaves the screen, so the index's later answer reloads nothing", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      let index = (): void => undefined;
      await page.route(`${server.origin}/`, (route) => {
        index = () => void route.continue().catch(() => undefined);
      });
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.reloading}`, { exact: true }).waitFor({ timeout: 10_000 });
      const watch = reloadWatch(page);
      // The app's own move, as back would make it, to a screen outside the campaign.
      await page.evaluate(() => {
        const w = globalThis as unknown as { history: { pushState: (s: null, t: string, u: string) => void }; dispatchEvent: (e: unknown) => void; PopStateEvent: new (type: string) => unknown };
        w.history.pushState(null, "", "/campaigns");
        w.dispatchEvent(new w.PopStateEvent("popstate"));
      });
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      index();
      await page.waitForTimeout(1_500);
      assert.equal(watch.reloadedAt(), null, "the press left with its banner");
      assert.equal(new URL(page.url()).pathname, "/campaigns");
    } finally {
      await context.close();
    }
  });

  test("the question's own Reload, when Hoard can't be reached, closes the question and gives the focus back to the banner's Reload", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await page.route("**/body", () => undefined);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Not stored yet.");
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await page.route(`${server.origin}/`, (route) => route.abort("internetdisconnected"));
      // Past the half second the question holds presses back as it opens.
      await sleep(600);
      await reloadQuestion(page).getByRole("button", { name: "Reload" }).click();
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.unreachable}`, { exact: true }).waitFor({ timeout: 15_000 });
      await reloadQuestion(page).waitFor({ state: "detached" });
      await waitFor("the focus on Reload", () => banner(page).getByRole("button", { name: "Reload" }).evaluate((b) => b === (b.ownerDocument as unknown as { activeElement: unknown }).activeElement));
      assert.equal(stand.hellos(), 1, "no reload");
      await page.getByRole("textbox", { name: "Page text" }).getByText("Not stored yet.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("the page takes no input once the reload is under way, and a reload that never finishes gives it back after 10 seconds", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      const path = `/c/${campaign}/pages/${made}`;
      await go(page, path);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      // The reload's own request for the page is held, so the old page stays, as on a link that stalls.
      await page.route(`${server.origin}${path}`, () => undefined);
      // The browser answers nothing from the page while its reload is pending, so the page notes what it was at the reload's start.
      await page.evaluate((reloading) => {
        const w = globalThis as unknown as { addEventListener: (type: string, run: () => void) => void; document: { body: { inert: boolean; innerText: string } }; atReload?: unknown };
        w.addEventListener("beforeunload", () => (w.atReload = { inert: w.document.body.inert, reloading: w.document.body.innerText.includes(reloading) }));
      }, LIVE_WORDS.reloading);
      const watch = reloadWatch(page);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      const at = await waitFor("the reload", () => watch.reloadedAt(), 10_000);
      await waitFor("the page given back", async () => !(await page.evaluate(() => (globalThis as unknown as { document: { body: { inert: boolean } } }).document.body.inert)), RELOAD_STUCK_MS + 5_000);
      assert.ok(Date.now() - at >= RELOAD_STUCK_MS - 500, "not before its bound");
      const atReload = await page.evaluate(() => (globalThis as unknown as { atReload?: unknown }).atReload ?? null);
      assert.deepEqual(atReload, { inert: true, reloading: true }, "no input from the reload's start, and the banner said it reloads");
      // The reload did not happen, and the banner says so, with the focus, which `inert` took, back on Reload (M5A1-FABLE-32).
      await banner(page).getByText(`${LIVE_WORDS.updated} ${LIVE_WORDS.unreachable}`, { exact: true }).waitFor();
      await waitFor("the focus on Reload", () => banner(page).getByRole("button", { name: "Reload" }).evaluate((b) => b === (b.ownerDocument as unknown as { activeElement: unknown }).activeElement));
      assert.equal(await page.getByRole("textbox", { name: "Page text" }).getAttribute("contenteditable"), "true");
      await page.unroute(`${server.origin}${path}`);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await waitFor("the reloaded page's socket", () => stand.hellos() >= 2, 20_000);
    } finally {
      await context.close();
    }
  });
});

describe("a copy another tab took before the closing editor's last write", () => {
  before(() => clearLoopbackLimits());

  test("a press asks for the tab's deletions and the text with them, though the copy held them before another tab took it", async () => {
    const { context, page, stand, campaign, made, dm } = await updatingPage();
    try {
      const secret = await secretStored(dm, campaign, made);
      await page.clock.install();
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      const saves = await savesHeld(page);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
      const frame = page.getByRole("group", { name: "Secret: Only you" });
      await frame.getByRole("button", { name: "Delete secret", exact: true }).click();
      await frame.getByRole("group", { name: SECRET_WORDS.deleteStep }).getByRole("button", { name: "Delete secret", exact: true }).click();
      await waitFor("the deletion's save held", () => saves.held() >= 1);
      await waitFor("the deletion in the copy", () => deviceHolds(page, secret));
      await copyTakenElsewhere(page, made);
      await goWithin(page, `/c/${campaign}`);
      await waitFor("the page closed", async () => (await page.getByRole("textbox", { name: "Page text" }).count()) === 0);
      // The closing waits out its 10 seconds for the save's answer, then writes the copy a last time, which finds it
      // taken. Another device's save then answers the save, so the save itself no longer counts.
      await page.clock.runFor(11_000);
      await saves.answer(409, { error: "page_changed", bodyRev: 99, secrets: [secret] });
      await page.clock.runFor(1_000);
      await page.clock.resume();
      await sleep(ANSWER_REACHES_MS);
      await banner(page).getByRole("button", { name: "Reload" }).click();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await reloadQuestion(page).getByRole("button", { name: "Keep editing" }).click();
      await reloadQuestion(page).waitFor({ state: "detached" });
      assert.equal(stand.hellos(), 1, "no reload");
    } finally {
      await context.close();
    }
  });

  test("the words over text a page turned read only under don't say the device keeps it", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await page.clock.install();
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      const saves = await savesHeld(page);
      await editing(page);
      await page.clock.pauseAt(Date.now() + 60_000);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Typed before the archive.");
      await page.clock.runFor(400);
      await waitFor("the copy", () => deviceHolds(page, "Typed before the archive."));
      assert.equal(saves.held(), 0, "no save went yet");
      await copyTakenElsewhere(page, made);
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign]);
      // The tab shown again reads the campaign again, and the page turns read only under the typing.
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await waitFor("the page read only", async () => (await page.getByRole("textbox", { name: "Page text" }).getAttribute("contenteditable")) === "false", 15_000);
      await page.clock.runFor(11_000);
      await saves.answer(409, { error: "campaign_archived" });
      await page.clock.runFor(1_000);
      await page.clock.resume();
      await sleep(ANSWER_REACHES_MS);
      await page.getByText("This campaign was archived while you were writing, so your last changes aren't saved.", { exact: true }).waitFor();
      assert.equal(await page.getByText("They stay on this device", { exact: false }).count(), 0);
      await page.getByRole("textbox", { name: "Page text" }).getByText("Typed before the archive.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("the next take-up opens the text the other tab wrote into the copy, not the words this tab could not keep there", async () => {
    const { context, page, stand, campaign, made } = await updatingPage();
    try {
      await page.clock.install();
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      const saves = await savesHeld(page);
      await editing(page);
      await page.clock.pauseAt(Date.now() + 60_000);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Typed before the archive.");
      await page.clock.runFor(400);
      await waitFor("the copy", () => deviceHolds(page, "Typed before the archive."));
      await copyTakenElsewhere(page, made);
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign]);
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await waitFor("the page read only", async () => (await page.getByRole("textbox", { name: "Page text" }).getAttribute("contenteditable")) === "false", 15_000);
      await page.clock.runFor(11_000);
      await saves.answer(409, { error: "campaign_archived" });
      await page.clock.runFor(1_000);
      await page.clock.resume();
      await sleep(ANSWER_REACHES_MS);
      await page.getByRole("textbox", { name: "Page text" }).getByText("Typed before the archive.").waitFor();
      // The other tab, which holds the copy now, writes its own text into it and lets the page go with it unsent.
      await otherTabWrote(page, made, "Typed before the archive.", "Written in the other tab.");
      // The campaign reopened, the tab takes the page and its copy up again.
      await db.query("update campaigns set archived_at = null where id = $1", [campaign]);
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await page.getByRole("textbox", { name: "Page text" }).getByText("Written in the other tab.").waitFor({ timeout: 15_000 });
      assert.equal(await page.getByRole("textbox", { name: "Page text" }).getByText("Typed before the archive.").count(), 0);
    } finally {
      await context.close();
    }
  });

  for (const otherWrote of [true, false]) {
    test(
      otherWrote
        ? "a take-up after a closing the device refused opens the text another tab wrote into the copy since, not this tab's words (M5A1-ASTRA-20)"
        : "a take-up after a closing the device refused keeps this tab's words over the copy's older text, which no tab wrote since",
      async () => {
        const { context, page, stand, campaign, made } = await updatingPage();
        try {
          await page.addInitScript(REFUSES_WHEN_FULL);
          await page.clock.install();
          await go(page, `/c/${campaign}/pages/${made}`);
          await waitFor("the first socket", () => stand.hellos() >= 1);
          const saves = await savesHeld(page);
          await editing(page);
          await page.clock.pauseAt(Date.now() + 60_000);
          const text = page.getByRole("textbox", { name: "Page text" });
          await text.click();
          await page.keyboard.insertText("Kept before.");
          await page.clock.runFor(400);
          await waitFor("the copy", () => deviceHolds(page, "Kept before."));
          // The device runs out of room, so the copy's next writes, the closing's last one included, are refused.
          await page.evaluate(() => void ((globalThis as unknown as { deviceIsFull: boolean }).deviceIsFull = true));
          await page.keyboard.insertText(" And more.");
          await page.clock.runFor(400);
          await db.query("update campaigns set archived_at = now() where id = $1", [campaign]);
          await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
          await waitFor("the page read only", async () => (await text.getAttribute("contenteditable")) === "false", 15_000);
          await page.clock.runFor(11_000);
          await saves.answer(409, { error: "campaign_archived" });
          await page.clock.runFor(1_000);
          await page.clock.resume();
          await sleep(ANSWER_REACHES_MS);
          await text.getByText("Kept before. And more.").waitFor();
          assert.equal(await deviceHolds(page, "And more."), false, "the device kept only the older text");
          await page.evaluate(() => void ((globalThis as unknown as { deviceIsFull: boolean }).deviceIsFull = false));
          // Room again: another tab takes the page, writes its own text into the copy, and lets the page go with it unsent.
          if (otherWrote) {
            await copyTakenElsewhere(page, made);
            await otherTabWrote(page, made, "Kept before.", "Written in the other tab.");
          }
          await db.query("update campaigns set archived_at = null where id = $1", [campaign]);
          await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
          if (otherWrote) {
            await text.getByText("Written in the other tab.").waitFor({ timeout: 15_000 });
            assert.equal(await text.getByText("And more.").count(), 0);
          } else {
            // The take-up leaves the copy's older body out, and the copy then holds the words on screen.
            await waitFor("the words in the copy", () => deviceHolds(page, "Kept before. And more."), 15_000);
            assert.equal((await text.innerText()).trim(), "Kept before. And more.");
          }
        } finally {
          await context.close();
        }
      },
    );
  }
});

describe("Reload where another sign-in stopped the screen", () => {
  // The device's cookie turns into another account's with no word to the tab, as after a sign-in in a tab it never
  // heard from. The tab learns of it from the server's refusal of its next request (D-261202-34).
  const STOPPED = "Another sign-in took over this device, so this page stopped. Reload to carry on.";

  test("the banner goes with the page, so one Reload stands, and with nothing on its way it reloads asking nothing, on a phone", async () => {
    const { context, page, stand, campaign, made } = await updatingPage(PHONE);
    const odo = await signedUpAccount(server, { email: newAddress("odo"), displayName: "Odo" });
    try {
      await go(page, `/c/${campaign}/pages/${made}`);
      await waitFor("the first socket", () => stand.hellos() >= 1);
      await editing(page);
      stand.latest()!.close({ code: CLOSE.version });
      await banner(page).getByText(LIVE_WORDS.updated, { exact: true }).waitFor();
      await useSession(context, server, odo);
      await page.getByRole("textbox", { name: "Page text" }).click();
      await page.keyboard.insertText("Typed after the other sign-in.");
      await page.getByText(STOPPED, { exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(await banner(page).count(), 0, "the banner went with the page");
      assert.equal(await page.getByRole("button", { name: "Reload" }).count(), 1, "one Reload");
      await layoutOk(page, PHONE, "taken-over");
      const watch = reloadWatch(page);
      let asked = false;
      await page.getByRole("button", { name: "Reload", exact: true }).click();
      await waitFor(
        "the reload",
        async () => {
          if (watch.reloadedAt() === null && (await page.getByRole("dialog").count()) > 0) asked = true;
          return watch.reloadedAt() !== null;
        },
        10_000,
      );
      assert.equal(asked, false, "nothing asked");
    } finally {
      await context.close();
    }
  });

  test("its Reload asks while a change is still on its way, Wait leaves the screen as it was, and once the change lands it reloads, on a phone", async () => {
    const wren = await signedUpAccount(server, { displayName: "Wren" });
    const odo = await signedUpAccount(server, { email: newAddress("odo"), displayName: "Odo" });
    const { context, page } = await open(PHONE, wren);
    try {
      await go(page, "/account");
      // The interface size's save never reaches the server, and is answered only when the test says.
      let held: Route | null = null;
      await page.route("**/api/account/look", (route) => void (held = route));
      await page.getByRole("radio", { name: "115%", exact: true }).click();
      await waitFor("the size's save on its way", () => held !== null);
      await useSession(context, server, odo);
      const name = page.getByRole("region", { name: "Display name", exact: true });
      await openLine(name);
      await name.getByLabel("New name", { exact: true }).fill("Wren of Vel");
      await name.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByText(STOPPED, { exact: true }).waitFor({ timeout: 15_000 });
      const watch = reloadWatch(page);
      const reload = page.getByRole("button", { name: "Reload", exact: true });
      await reload.click();
      await page.getByText(`${STOPPED} ${LIVE_WORDS.reloading}`, { exact: true }).waitFor();
      await reloadQuestion(page).waitFor({ timeout: 10_000 });
      await layoutOk(page, PHONE, "taken-over-question");
      // Past the half second the question holds presses back as it opens.
      await sleep(600);
      await reloadQuestion(page).getByRole("button", { name: "Wait", exact: true }).click();
      await reloadQuestion(page).waitFor({ state: "detached" });
      await page.getByText(STOPPED, { exact: true }).waitFor();
      assert.equal(watch.reloadedAt(), null, "no reload");
      // The server refuses the save as it refuses any request named for the session another sign-in replaced.
      await held!.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "session_changed" }) });
      await sleep(ANSWER_REACHES_MS);
      await reload.click();
      await waitFor("the reload", () => watch.reloadedAt() !== null, 10_000);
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
  // Each part of the file starts with the address's slow limits cleared: its sign-ups pass the 30 invites an hour one
  // address may redeem (REDEEM_IP).
  before(() => clearLoopbackLimits());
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
      await page.getByRole("button", { name: "Preview as" }).click();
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
