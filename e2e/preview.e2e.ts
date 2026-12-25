import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Request } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * **Preview as** in the browser (docs/design/m4-audiences.md, sections 5.4
 * and 8, Appendix C, and section 12's Preview row's browser part, the
 * Device copies row's preview case, and Flows end to end and Narrow
 * screens for commit 5). A DM opens **Preview as** from a page's menu,
 * picks Bree among five Players, one with a 40-character name, and the
 * campaign then reads as Bree's device reads it under the banner: her
 * page counts, the party's page with an 80-character title read only, the
 * page shared with her, and no page she cannot read, her own only-me page
 * included, with no menu, editor, Trash, Members, Settings or **Who knows
 * what**, and every read sent with the header. **Back to DM view** and a
 * reload each end it, and **A Viewer** reads the party's pages. A Player
 * who leaves between two of the preview's reads ends it at the next, which
 * a move sends, and one who leaves while a read is out ends it at that
 * read, each with words over the DM's view until the page moves from where
 * they were first drawn, so a move made before the DM's view loaded takes
 * them to the page it lands on. At a phone
 * and a laptop width, each state passes the layout checks every screen
 * takes. Then, at one width, nothing waiting on the device sends while a
 * preview lasts, neither the page's own held save nor the device copies'
 * sender, and each goes once it ends. A DM's kept copies, one stuck on
 * a conflict and one of a page the Player cannot read, stay as they were
 * through a preview, whose 404 deletes nothing (OPUS-27), and so does a
 * DM's own read answered 404 after the preview started, which the tab
 * drops, until the copy sender meets the same 404 once the preview ends
 * (D-261207-12). A copy sender's
 * run already going when a preview starts sends nothing more until it
 * ends (OPUS-1). A campaign read held, then failed, as a preview starts
 * still shows the banner (M4E-SOL-02). Leaving the campaign, and a
 * sign-out then a sign-in again, each end a preview, and a title typed
 * after saves (OPUS-3). axe-core is no
 * dependency of this app, so the layout checks and the controls'
 * accessible names, by which each step finds them, stand for an automated
 * accessibility scan. Every page records each `securitypolicyviolation`
 * and console error, which the last test fails on.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];
const watched: Page[] = [];
const seenViolations: string[] = [];

const LONG_NAME = "Fenwick Oakhart of the Silver Lanterns X";
const PLAYER_NAMES = ["Bree", "Corin", "Dana", "Eli", LONG_NAME] as const;
const BANNER = "Previewing as Bree. This is exactly what Bree sees. Editing is off while you preview";
const NOT_AVAILABLE = "This page isn't available. It may have been deleted.";

before(async () => {
  assert.equal(LONG_NAME.length, 40);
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

const RECORD_VIOLATIONS = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI + " " + (e.sample || "")));
`;

async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  watched.push(page);
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return { context, page };
}

async function done(context: BrowserContext): Promise<void> {
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    const found = await page.evaluate(() => (globalThis as unknown as { __violations: string[] }).__violations).catch(() => []);
    for (const v of found) seenViolations.push(`${page.url()}: ${v}`);
  }
  await context.close();
}

async function layoutOk(page: Page, size: Size, name: string, opts: { fullPage?: boolean } = {}): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m4e-${name}-${size.width}`, { fullPage: opts.fullPage ?? true });
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function api(account: TestAccount, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${server.origin}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

async function share(account: TestAccount, campaignId: string, pageId: string, body: unknown): Promise<void> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/audience`, body);
  assert.equal(res.status, 200, await res.clone().text());
}

async function accountId(account: TestAccount): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
  return rows[0]!.id;
}

async function storedBody(pageId: string): Promise<{ text: string; rev: number }> {
  const { rows } = await db.query<{ body: unknown; body_rev: number }>("select body, body_rev from pages where id = $1", [pageId]);
  return { text: JSON.stringify(rows[0]?.body ?? null), rev: rows[0]?.body_rev ?? -1 };
}

/** A title of exactly 80 characters, the longest a title may be, ending in a letter. */
function longTitle(prefix: string): string {
  const title = `${prefix} the Harbormaster of Saltmere and Keeper of the Drowned Bells of the Lantern Road Vellmoor`.slice(0, 80);
  return title.endsWith(" ") ? `${title.slice(0, 79)}s` : title;
}

let cast: { dm: TestAccount; players: TestAccount[]; viewer: TestAccount } | null = null;

async function castOf(): Promise<NonNullable<typeof cast>> {
  if (cast !== null) return cast;
  await clearLoopbackLimits();
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const players: TestAccount[] = [];
  for (const displayName of PLAYER_NAMES) players.push(await signedUpAccount(server, { displayName }));
  const viewer = await signedUpAccount(server, { displayName: "Vale" });
  cast = { dm, players, viewer };
  return cast;
}

/**
 * A campaign with the cast, and its pages: Mira, an 80-character title, and
 * the Docks for the party, the Ledger shared with Bree, Corin's letter
 * with Corin, the DMs' plans, and Bree's own diary, only hers.
 */
async function world(width: number) {
  const c = await castOf();
  const campaign = await newCampaign(server, c.dm, longCampaignName());
  for (const p of c.players) await addMember(campaign.id, p.email, "player");
  await addMember(campaign.id, c.viewer.email, "viewer");
  const [bree, corin] = [await accountId(c.players[0]!), await accountId(c.players[1]!)];
  const mira = await newPage(c.dm, campaign.id, "person", longTitle(`Mira ${width}`));
  await share(c.dm, campaign.id, mira.id, { audience: "party" });
  const docks = await newPage(c.dm, campaign.id, "place", "The Docks");
  await share(c.dm, campaign.id, docks.id, { audience: "party" });
  const ledger = await newPage(c.dm, campaign.id, "lore", "Ledger");
  await share(c.dm, campaign.id, ledger.id, { audience: "chosen", readers: [bree] });
  const letter = await newPage(c.dm, campaign.id, "lore", "Corin's letter");
  await share(c.dm, campaign.id, letter.id, { audience: "chosen", readers: [corin] });
  const plans = await newPage(c.dm, campaign.id, "person", "The DMs' plans");
  const diary = await newPage(c.players[0]!, campaign.id, "person", "Bree's diary");
  return { id: campaign.id, ...c, breeId: bree, mira, docks, ledger, letter, plans, diary };
}

/** Moves within the app, as a link does, so what the tab holds in memory stays. */
async function goWithin(page: Page, to: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, to);
}

/** The index's rows, read from the side on a wide screen and from the menu on a phone, which closes again. */
async function indexRows(page: Page, size: Size): Promise<string[]> {
  if (size.phone) await press(size, page.getByRole("button", { name: "Menu" }));
  const index = page.getByRole("navigation", { name: "Campaign" }).last();
  await index.getByRole("link", { name: "Home" }).waitFor();
  const rows = (await index.getByRole("link").allTextContents()).map((t) => t.replace(/\s+/g, " ").trim());
  if (size.phone) await page.keyboard.press("Escape");
  return rows;
}

/** Opens the page's menu and its **Preview as** list. */
async function previewList(page: Page, size: Size): Promise<Locator> {
  await press(size, page.getByRole("button", { name: "Page actions" }));
  await press(size, page.getByRole("button", { name: "Preview as", exact: true }));
  const list = page.getByRole("group", { name: "Preview as" });
  await list.getByRole("button", { name: "Preview as Bree", exact: true }).waitFor();
  return list;
}

/** The requests a page sends from now, with their method, path and preview header. */
function recordRequests(page: Page): Array<{ method: string; path: string; preview: string | undefined }> {
  const seen: Array<{ method: string; path: string; preview: string | undefined }> = [];
  page.on("request", (req: Request) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith("/api/")) seen.push({ method: req.method(), path: url.pathname, preview: req.headers()[PREVIEW_HEADER] });
  });
  return seen;
}

/** The reads of page content, which carry the header while a preview lasts (section 5.4). */
const PREVIEWABLE = /^\/api\/campaigns\/[^/]+(\/pages(\/[^/]+(\/preview|\/linked-from)?)?)?$/;

describe("Preview as, end to end", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`a DM previews as Bree from a page's menu, reads what she reads, goes back, previews as a Viewer, and a reload ends it, at ${size.width} px`, async () => {
      const w = await world(size.width);
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        const list = await previewList(page, size);
        const names = (await list.getByRole("button").allTextContents()).map((t) => t.trim().replaceAll("\u00a0", " "));
        assert.deepEqual(names, [...[...PLAYER_NAMES].sort((a, b) => a.localeCompare(b)), "A Viewer · what the party sees"]);
        await layoutOk(page, size, "preview-menu", { fullPage: false });

        const requests = recordRequests(page);
        await press(size, list.getByRole("button", { name: "Preview as Bree", exact: true }));
        const banner = page.getByRole("region", { name: "Preview" });
        await banner.getByText(BANNER, { exact: true }).waitFor();
        await page.getByRole("heading", { level: 1, name: w.mira.title }).waitFor();
        assert.equal(await page.getByRole("textbox", { name: "Title" }).count(), 0, "the title reads as Bree reads it");
        assert.equal(await page.getByRole("button", { name: "Page actions" }).count(), 0, "no menu");
        assert.equal(await page.getByRole("button", { name: "Bold", exact: true }).count(), 0, "no formatting bar");
        const rows = await indexRows(page, size);
        for (const hidden of ["Members", "Settings", "Trash", "Who knows what"]) assert.ok(!rows.includes(hidden), `${hidden} is hidden`);
        assert.ok(rows.some((r) => /^People ?1\b/.test(r)), `Bree's count of people, without her diary: ${rows.join(" | ")}`);
        assert.ok(rows.some((r) => /^Lore ?1\b/.test(r)), "the Ledger alone");
        await layoutOk(page, size, "preview-banner", { fullPage: false });

        await goWithin(page, `/c/${w.id}/pages/${w.ledger.id}`);
        await page.getByRole("heading", { level: 1, name: "Ledger" }).waitFor();
        await banner.getByText(BANNER, { exact: true }).waitFor();
        for (const hidden of [w.plans, w.letter, w.diary]) {
          await goWithin(page, `/c/${w.id}/pages/${hidden.id}`);
          await page.getByText(NOT_AVAILABLE, { exact: true }).waitFor();
        }
        await goWithin(page, `/c/${w.id}/members`);
        // As Bree reads it, but for what a preview can't do (WORDS-01).
        await page.getByText(`You're a Player. What your DM shares with you is in the sections ${size.phone ? "under Menu" : "on the left"}.`, { exact: true }).waitFor();
        await goWithin(page, `/c/${w.id}/factions`);
        await page.getByText("Nothing in this section is shared with you yet.", { exact: true }).waitFor();
        await goWithin(page, `/c/${w.id}/people`);
        await page.getByRole("link", { name: w.mira.title }).waitFor();
        assert.equal(await page.getByRole("link", { name: "Bree's diary" }).count(), 0);
        assert.equal(await page.getByRole("link", { name: /^New person/ }).count(), 0, "no New page");
        await layoutOk(page, size, "preview-list");

        // Every read of page content went with the header, and nothing but the menu's matches went as anything but a read.
        const previewed = requests.filter((r) => PREVIEWABLE.test(r.path) && r.method === "GET");
        assert.ok(previewed.length >= 5, "the preview read pages");
        for (const r of previewed) assert.equal(r.preview, w.breeId, `${r.method} ${r.path} carried the header`);
        assert.deepEqual(requests.filter((r) => r.method !== "GET" && !r.path.endsWith("/pages/match")), [], "nothing but reads");

        await press(size, banner.getByRole("button", { name: "Back to DM view" }));
        await banner.waitFor({ state: "detached" });
        await goWithin(page, `/c/${w.id}/pages/${w.mira.id}`);
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        assert.ok((await indexRows(page, size)).includes("Members"), "the DM's index again");
        const after = requests.length;

        const again = await previewList(page, size);
        await press(size, again.getByRole("button", { name: "Preview as a Viewer, what the party sees" }));
        await banner.getByText("Previewing as a Viewer. This is exactly what the party sees. Editing is off while you preview", { exact: true }).waitFor();
        await page.getByRole("heading", { level: 1, name: w.mira.title }).waitFor();
        for (const r of requests.slice(after).filter((r) => PREVIEWABLE.test(r.path) && r.method === "GET" && r.preview !== undefined)) assert.equal(r.preview, "party");
        await goWithin(page, `/c/${w.id}/pages/${w.ledger.id}`);
        await page.getByText(NOT_AVAILABLE, { exact: true }).waitFor();
        await layoutOk(page, size, "preview-viewer");

        // The preview lives in the tab's memory, so a reload ends it.
        await page.reload();
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        assert.equal(await page.getByRole("region", { name: "Preview" }).count(), 0, "no banner after a reload");
      } finally {
        await done(context);
      }
    });
  }

  // The preview of Mira reads the campaign, then the page, then its Linked from, each once the one before has answered,
  // so the Player's leave must land at a known point among them: a move made while one is out could follow the end that
  // read brings, and the words go with the move.
  const LEFT = `${LONG_NAME} isn't a player here any more, so the preview ended.`;

  test("a Player who left between two of the preview's reads: the next read, sent by a move, ends the preview and says so", async () => {
    const w = await world(1);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      const out = new Set<Request>();
      let lastRead = false;
      page.on("request", (r) => {
        if (r.headers()[PREVIEW_HEADER] !== undefined) out.add(r);
      });
      const answered = (r: Request) => {
        out.delete(r);
        if (r.headers()[PREVIEW_HEADER] !== undefined && new URL(r.url()).pathname === `/api/campaigns/${w.id}/pages/${w.mira.id}/linked-from`) lastRead = true;
      };
      page.on("requestfinished", answered);
      page.on("requestfailed", answered);
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: `Preview as ${LONG_NAME}`, exact: true }).click();
      await page.getByRole("region", { name: "Preview" }).waitFor();
      await page.getByRole("heading", { level: 1, name: w.mira.title }).waitFor();
      await waitFor("the preview's reads of Mira answered", () => (lastRead && out.size === 0) || null);
      await db.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.id, await accountId(w.players[4]!)]);
      await goWithin(page, `/c/${w.id}/pages/${w.docks.id}`);
      await page.getByText(LEFT, { exact: true }).waitFor();
      assert.equal(await page.getByRole("region", { name: "Preview" }).count(), 0);
      assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), "The Docks");
      await layoutOk(page, LAPTOP, "preview-ended");
      await addMember(w.id, w.players[4]!.email, "player");
    } finally {
      await done(context);
    }
  });

  test("a Player who left while a read of the preview was out: that read ends the preview and says so with no move, until the page moves", async () => {
    const w = await world(8);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      // The preview's first read, the campaign's, waits until the Player has left.
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const held = new Promise<void>((r) => (reached = r));
      await page.route(
        (url) => url.pathname === `/api/campaigns/${w.id}`,
        async (route) => {
          if (route.request().headers()[PREVIEW_HEADER] === undefined) return route.continue();
          reached();
          await released;
          await route.continue();
        },
      );
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: `Preview as ${LONG_NAME}`, exact: true }).click();
      await page.getByRole("region", { name: "Preview" }).waitFor();
      await held;
      await db.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.id, await accountId(w.players[4]!)]);
      release();
      await page.getByText(LEFT, { exact: true }).waitFor();
      assert.equal(await page.getByRole("region", { name: "Preview" }).count(), 0);
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), w.mira.title);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await goWithin(page, `/c/${w.id}/pages/${w.docks.id}`);
      await waitFor("the Docks in the DM's view", async () => (await page.getByRole("textbox", { name: "Title" }).inputValue()) === "The Docks" || null);
      assert.equal(await page.getByText(LEFT, { exact: true }).count(), 0, "the words go once the page moves");
      await addMember(w.id, w.players[4]!.email, "player");
    } finally {
      await done(context);
    }
  });

  test("a Player who left while a read of the preview was out, with a move made before the DM's view loaded: the words show on the page the move lands on, until the next move", async () => {
    const w = await world(9);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      // The preview's campaign read waits until the Player has left, and once it ends the preview, the DM's own reads of
      // the campaign wait too, so the DM's view is still loading when the page moves.
      let releasePreview!: () => void;
      const previewGoes = new Promise<void>((r) => (releasePreview = r));
      let previewHeld!: () => void;
      const previewWaits = new Promise<void>((r) => (previewHeld = r));
      let holdDm = false;
      let releaseDm!: () => void;
      const dmGoes = new Promise<void>((r) => (releaseDm = r));
      let dmHeld!: () => void;
      const dmWaits = new Promise<void>((r) => (dmHeld = r));
      await page.route(
        (url) => url.pathname === `/api/campaigns/${w.id}`,
        async (route) => {
          if (route.request().headers()[PREVIEW_HEADER] !== undefined) {
            previewHeld();
            await previewGoes;
          } else if (holdDm) {
            dmHeld();
            await dmGoes;
          }
          await route.continue();
        },
      );
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: `Preview as ${LONG_NAME}`, exact: true }).click();
      const banner = page.getByRole("region", { name: "Preview" });
      await banner.waitFor();
      await previewWaits;
      await db.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.id, await accountId(w.players[4]!)]);
      holdDm = true;
      releasePreview();
      await banner.waitFor({ state: "detached" });
      await dmWaits;
      await goWithin(page, `/c/${w.id}/pages/${w.docks.id}`);
      assert.equal(await page.getByRole("textbox", { name: "Title" }).count(), 0, "the DM's view still loads");
      holdDm = false;
      releaseDm();
      await page.getByText(LEFT, { exact: true }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), "The Docks");
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await goWithin(page, `/c/${w.id}/pages/${w.mira.id}`);
      await waitFor("Mira in the DM's view", async () => (await page.getByRole("textbox", { name: "Title" }).inputValue()) === w.mira.title || null);
      assert.equal(await page.getByText(LEFT, { exact: true }).count(), 0, "the words go at the next move");
      await addMember(w.id, w.players[4]!.email, "player");
    } finally {
      await done(context);
    }
  });
});

/** What this device keeps of its copies: each record's text, by key. */
async function records(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
    const out: Record<string, string> = {};
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i) ?? "";
      if (key.startsWith("hoard.draft.")) out[key] = storage.getItem(key) ?? "";
    }
    return out;
  });
}

async function adopted(page: Page): Promise<void> {
  await waitFor("the epoch", () => page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch") !== null || null));
}

/** A copy of `pageId` under this device's epoch, as a tab of the account would have left it. */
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

const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const SHOWN_AGAIN = `document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("online"))`;

describe("nothing sends while a preview lasts, and a DM's copies stay as they were", () => {
  test("the page's held save and a copy for the sender both wait out a preview, and go once it ends", async () => {
    const w = await world(2);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      await adopted(page);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      // Saves fail for now, so what is typed waits on the device and in the page's queue.
      await page.route("**/body", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
      await page.locator(".ProseMirror").first().click();
      await page.keyboard.type("Typed before the preview.");
      await waitFor("the copy", async () => Object.values(await records(page)).some((r) => r.includes("Typed before the preview.")) || null);
      // A copy of the Ledger that the device copies' sender would send at once.
      await seedCopy(page, w.ledger.id, w.id, { body: doc("Kept for the sender."), title: "Ledger" });
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      await page.getByRole("region", { name: "Preview" }).waitFor();
      const writes = recordRequests(page);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      // The connection back and the tab shown again, which would start the sender and the held saves, while the preview lasts.
      for (let i = 0; i < 4; i++) {
        await page.evaluate(SHOWN_AGAIN);
        await new Promise((r) => setTimeout(r, 1_500));
      }
      assert.deepEqual(writes.filter((r) => r.method !== "GET" && !r.path.endsWith("/pages/match")), [], "nothing sent");
      assert.equal((await storedBody(w.mira.id)).text.includes("Typed before the preview."), false);
      assert.equal((await storedBody(w.ledger.id)).text.includes("Kept for the sender."), false);
      await page.getByRole("region", { name: "Preview" }).getByRole("button", { name: "Back to DM view" }).click();
      await waitFor("the held save stored", async () => (await storedBody(w.mira.id)).text.includes("Typed before the preview.") || null, 30_000);
      await page.evaluate(SHOWN_AGAIN);
      await waitFor("the copy sent", async () => (await storedBody(w.ledger.id)).text.includes("Kept for the sender.") || null, 30_000);
      assert.ok(writes.some((r) => r.method === "POST" && r.path.endsWith("/body")), "they went once the preview ended");
    } finally {
      await done(context);
    }
  });

  test("a DM's copy stuck on a conflict and a copy of a page Bree cannot read stay as they were through a preview, and so do the tab's role and the header's line (OPUS-27)", async () => {
    const w = await world(3);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await adopted(page);
      await seedCopy(page, w.mira.id, w.id, { body: doc("Mine, kept on this device."), title: w.mira.title, stuck: "conflict" });
      await seedCopy(page, w.plans.id, w.id, { body: doc("Plans kept on this device."), title: "The DMs' plans", stuck: "conflict" });
      await page.reload();
      await page.getByRole("button", { name: "2 pages not saved" }).waitFor();
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      // The two seeded copies, apart from the claim the open page's editor keeps.
      const copies = async () => Object.fromEntries(Object.entries(await records(page)).filter(([key]) => key.endsWith(`.${w.mira.id}`) || key.endsWith(`.${w.plans.id}`)));
      const before = await copies();
      assert.equal(Object.keys(before).length, 2);
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      await page.getByRole("region", { name: "Preview" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "2 pages not saved" }).count(), 0, "the banner stands in the header's line's place");
      await goWithin(page, `/c/${w.id}/pages/${w.mira.id}`);
      await page.getByRole("heading", { level: 1, name: w.mira.title }).waitFor();
      await page.locator(".ProseMirror, [aria-label='Page text']").first().waitFor();
      assert.equal(await page.getByText("Mine, kept on this device.").count(), 0, "the preview shows Bree's page, not the DM's copy");
      assert.equal(await page.getByRole("button", { name: "Discard my changes" }).count(), 0);
      await goWithin(page, `/c/${w.id}/pages/${w.plans.id}`);
      await page.getByText(NOT_AVAILABLE, { exact: true }).waitFor();
      await new Promise((r) => setTimeout(r, 1_000));
      assert.deepEqual(await copies(), before, "the previewed 404 deleted no copy, and nothing marked one");
      await page.getByRole("region", { name: "Preview" }).getByRole("button", { name: "Back to DM view" }).click();
      await page.getByRole("button", { name: "2 pages not saved" }).waitFor();
      assert.deepEqual(await copies(), before, "the copies and their marks, after the preview");
      // The DM's own read of the plans shows the copy, as it did before.
      await goWithin(page, `/c/${w.id}/pages/${w.plans.id}`);
      await page.getByText("Plans kept on this device.").first().waitFor();
    } finally {
      await done(context);
    }
  });

  test("a copy sender's run already going when a preview starts sends nothing more until it ends (OPUS-1)", async () => {
    const w = await world(4);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      await adopted(page);
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      // The sender's own read of the Ledger, which carries no header, waits until the preview has started.
      let release!: () => void;
      const opened = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const waiting = new Promise<void>((r) => (reached = r));
      await page.route(
        (url) => url.pathname === `/api/campaigns/${w.id}/pages/${w.ledger.id}`,
        async (route) => {
          if (route.request().method() !== "GET" || route.request().headers()[PREVIEW_HEADER] !== undefined) return route.continue();
          reached();
          await opened;
          await route.continue();
        },
      );
      await seedCopy(page, w.ledger.id, w.id, { body: doc("Sent by a run begun before."), title: "Ledger" });
      await page.evaluate(SHOWN_AGAIN);
      await waiting;
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      await page.getByRole("region", { name: "Preview" }).waitFor();
      const writes = recordRequests(page);
      release();
      await new Promise((r) => setTimeout(r, 3_000));
      assert.deepEqual(writes.filter((r) => r.method !== "GET" && !r.path.endsWith("/pages/match")), [], "the run stopped at its next check");
      assert.equal((await storedBody(w.ledger.id)).text.includes("Sent by a run begun before."), false);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.getByRole("region", { name: "Preview" }).getByRole("button", { name: "Back to DM view" }).click();
      await page.evaluate(SHOWN_AGAIN);
      await waitFor("the copy sent once the preview ended", async () => (await storedBody(w.ledger.id)).text.includes("Sent by a run begun before.") || null, 30_000);
    } finally {
      await done(context);
    }
  });

  test("a DM's reread held across a preview's start and answered 404 deletes no copy, and the copy sender deletes it once the preview ends (D-261207-12)", async () => {
    const w = await world(7);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.plans.id}`, w.dm);
    try {
      await adopted(page);
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      const kept = async () => Object.entries(await records(page)).filter(([key]) => key.endsWith(`.${w.plans.id}`));
      // The open page's editor claims the page's record first, so the copy written after it stands as another tab's would.
      await waitFor("the editor's claim", async () => (await kept()).length === 1 || null);
      await seedCopy(page, w.plans.id, w.id, { body: doc("Plans kept on this device."), title: "The DMs' plans" });
      const copy = async () => (await kept()).filter(([, text]) => text.includes("Plans kept on this device."));
      assert.equal((await copy()).length, 1);
      // Every read of the plans without the header waits: the page's own reread as the tab is shown again, and the sender's.
      let release!: () => void;
      const opened = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const waiting = new Promise<void>((r) => (reached = r));
      await page.route(
        (url) => url.pathname === `/api/campaigns/${w.id}/pages/${w.plans.id}`,
        async (route) => {
          if (route.request().method() !== "GET" || route.request().headers()[PREVIEW_HEADER] !== undefined) return route.continue();
          reached();
          await opened;
          await route.continue();
        },
      );
      await page.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
      await waiting;
      // The page goes for good meanwhile, so each of those reads answers 404 once it goes on.
      await db.query("delete from pages where id = $1", [w.plans.id]);
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      await page.getByRole("region", { name: "Preview" }).waitFor();
      await page.getByText(NOT_AVAILABLE, { exact: true }).waitFor();
      release();
      await new Promise((r) => setTimeout(r, 2_000));
      assert.equal((await copy()).length, 1, "a 404 the tab dropped deleted no copy");
      await page.unrouteAll({ behavior: "ignoreErrors" });
      // Away from the page, so the copy sender alone reads it again once the preview ends.
      await goWithin(page, `/c/${w.id}`);
      await page.getByRole("region", { name: "Preview" }).getByRole("button", { name: "Back to DM view" }).click();
      await waitFor("the copy sender deleted the copy", async () => (await copy()).length === 0 || null, 30_000);
    } finally {
      await done(context);
    }
  });

  test("a campaign read held, then failed, as a preview starts shows the banner with Back to DM view, and not the DM's unsaved pages (M4E-SOL-02)", async () => {
    const w = await world(5);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await adopted(page);
      await seedCopy(page, w.plans.id, w.id, { body: doc("Plans kept on this device."), title: "The DMs' plans", stuck: "conflict" });
      await page.reload();
      const unsaved = page.getByRole("link", { name: "1 page not saved" });
      await unsaved.waitFor();
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      // The campaign's read under the preview waits, then fails.
      let fail!: () => void;
      const failing = new Promise<void>((r) => (fail = r));
      await page.route(
        (url) => url.pathname === `/api/campaigns/${w.id}`,
        async (route) => {
          if (route.request().headers()[PREVIEW_HEADER] === undefined) return route.continue();
          await failing;
          await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' });
        },
      );
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      const banner = page.getByRole("region", { name: "Preview" });
      await banner.getByText(BANNER, { exact: true }).waitFor();
      await banner.getByRole("button", { name: "Back to DM view" }).waitFor();
      assert.equal(await unsaved.count(), 0, "no unsaved pages' line while the campaign loads");
      fail();
      await page.getByRole("button", { name: "Try again" }).waitFor();
      await banner.getByRole("button", { name: "Back to DM view" }).waitFor();
      assert.equal(await unsaved.count(), 0, "nor once its read failed");
      await layoutOk(page, LAPTOP, "preview-failed", { fullPage: false });
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await banner.getByRole("button", { name: "Back to DM view" }).click();
      await banner.waitFor({ state: "detached" });
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      await unsaved.waitFor();
    } finally {
      await done(context);
    }
  });
});

async function storedTitle(pageId: string): Promise<string | null> {
  const { rows } = await db.query<{ title: string }>("select title from pages where id = $1", [pageId]);
  return rows[0]?.title ?? null;
}

describe("a preview ends as the tab leaves its campaign or its sign-in", () => {
  test("leaving the campaign for Your campaigns ends a preview, and a title typed back in the campaign saves (OPUS-3)", async () => {
    const w = await world(6);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      const list = await previewList(page, LAPTOP);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      const banner = page.getByRole("region", { name: "Preview" });
      await banner.waitFor();
      await page.getByRole("button", { name: "Account: Ash" }).click();
      await page.getByRole("link", { name: "Your campaigns", exact: true }).click();
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      assert.equal(await banner.count(), 0);
      await page.locator(`a[href="/c/${w.id}"]`).click();
      await page.getByRole("navigation", { name: "Campaign" }).last().getByRole("link", { name: "Home" }).waitFor();
      assert.equal(await banner.count(), 0, "the campaign opens as the DM's again");
      await goWithin(page, `/c/${w.id}/pages/${w.mira.id}`);
      const title = page.getByRole("textbox", { name: "Title" });
      await title.fill("Mira the Elder");
      await title.press("Enter");
      await waitFor("the title saved", async () => (await storedTitle(w.mira.id)) === "Mira the Elder" || null, 30_000);
    } finally {
      await done(context);
    }
  });

  test("a sign-out and a sign-in again end a preview, and a title typed after saves (OPUS-3)", async () => {
    // A DM of their own, since signing out ends the session the other tests' DM shares.
    const c = await castOf();
    const dm = await signedUpAccount(server, { displayName: "Rook" });
    const campaign = await newCampaign(server, dm, longCampaignName());
    await addMember(campaign.id, c.players[0]!.email, "player");
    const mira = await newPage(dm, campaign.id, "person", "Mira");
    await share(dm, campaign.id, mira.id, { audience: "party" });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${mira.id}`, dm);
    try {
      const list = await previewList(page, LAPTOP);
      // The previewed page's Linked from, read as Bree, the last of the preview's reads: once it answers, none is out as
      // the session ends, where one the server took after that would answer 401. Its words cannot tell the preview's
      // panel from the DM's own, which reads the same, so the read itself is waited for.
      const previewRead = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith("/linked-from") && res.request().headers()[PREVIEW_HEADER] !== undefined);
      await list.getByRole("button", { name: "Preview as Bree", exact: true }).click();
      const banner = page.getByRole("region", { name: "Preview" });
      await banner.waitFor();
      await previewRead;
      await page.getByRole("button", { name: "Account: Rook" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      await page.getByLabel("Email", { exact: true }).fill(dm.email);
      await page.getByLabel("Password", { exact: true }).fill(dm.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL((url) => url.pathname !== "/signin");
      await goWithin(page, `/c/${campaign.id}/pages/${mira.id}`);
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      assert.equal(await banner.count(), 0, "the new sign-in shows no preview");
      await title.fill("Mira the Elder");
      await title.press("Enter");
      await waitFor("the title saved", async () => (await storedTitle(mira.id)) === "Mira the Elder" || null, 30_000);
    } finally {
      await done(context);
    }
  });
});

describe("Preview as's protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning but the 404s a preview reads and the saves refused on purpose", () => {
    assert.ok(watched.length >= 4, "the suite watched its pages");
    assert.deepEqual(seenViolations, []);
    // A page the viewer cannot read answers 404, and so does a read under a preview whose Player left between two of its statements,
    // and the DM's own read of a page's history that a test deleted while it was out.
    const notFound = /^Failed to load resource: the server responded with a status of 404 \(Not Found\) \(\S+\/pages\/[^/]+(\/linked-from|\/preview|\/history)?\)$/;
    // The saves and the campaign read the tests refuse on purpose.
    const refusedSave = /^Failed to load resource: the server responded with a status of 503 \(Service Unavailable\) \(\S+(\/body|\/api\/campaigns\/[^/]+)\)$/;
    const notAPlayer = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !notFound.test(e) && !refusedSave.test(e) && !notAPlayer.test(e)), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
