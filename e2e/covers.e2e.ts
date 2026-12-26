import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import sharp from "sharp";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, newCampaign } from "./campaigns.ts";
import { startEgressStub, type EgressStub } from "../server/fixtures/egressStub.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * A page's cover in the browser (docs/design/m4b-covers.md, sections 5.3
 * and 8, Appendix A, and section 12's Screens and Flows end to end rows):
 * each shape's header and each list's avatar at every width with a 3:4, a
 * 4:1 and a 100 px picture and an 80-character title, **Add a cover**,
 * **Move** by drag, tap and the arrow keys with its previews in their real
 * masks, **Description**, **Remove cover** with **Undo**, the offline
 * words, a preview with no controls, the flows of a DM and a Player, and
 * a cover from its address, typed or pasted into the sheet, which the
 * server fetches through a stand-in for the egress proxy and the internet
 * (server/fixtures/egressStub.ts), with fetch by address on and off
 * (section 11's row for m4b's commit 4). Every picture is drawn by the
 * test itself.
 *
 * Every page records each `securitypolicyviolation` and each `blob:`
 * address made and revoked, and the last test fails on any violation, any
 * Trusted Types error or any address left unrevoked.
 */

type Size = { width: number; height: number; phone: boolean };
const WIDTHS: readonly Size[] = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
  { width: 1280, height: 800, phone: false },
];
const PHONE = WIDTHS[2]!;
const LAPTOP = WIDTHS[4]!;

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
let stub: EgressStub;
const consoles: ConsoleWatch[] = [];
const seenViolations: string[] = [];
const unrevoked: string[] = [];

/** The server's settings for its ways out: the stand-in's proxies, and its certificate trusted as a real host's is. */
function egressEnv(): Record<string, string> {
  return { EGRESS_STRICT_PROXY: stub.strictProxy, EGRESS_PUBLIC_PROXY: stub.publicProxy, NODE_EXTRA_CA_CERTS: stub.caPath };
}

before(async () => {
  stub = await startEgressStub();
  stub.dns.set("pictures.example.com", ["93.184.215.14"]);
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: egressEnv() });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
  await stub?.close();
});

/** Records every policy violation, and every `blob:` address made and revoked, before any script of the page's own runs. */
const RECORD = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI + " " + (e.sample || "")));
  window.__blobs = new Set();
  const make = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (o) => { const u = make(o); window.__blobs.add(u); return u; };
  URL.revokeObjectURL = (u) => { window.__blobs.delete(u); return revoke(u); };
`;

type Win = { __violations: string[]; __blobs: Set<string> };

async function done(context: BrowserContext): Promise<void> {
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    const seen = await page
      .evaluate(() => {
        const w = globalThis as unknown as Partial<Win>;
        return { violations: w.__violations ?? ["the page's record is missing"], blobs: w.__blobs ? [...w.__blobs] : [] };
      })
      .catch(() => ({ violations: [], blobs: [] }));
    for (const v of seen.violations) seenViolations.push(`${page.url()}: ${v}`);
    for (const b of seen.blobs) unrevoked.push(`${page.url()}: ${b}`);
  }
  await context.close();
}

async function newContext(size: Size, account: TestAccount): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, permissions: ["clipboard-read", "clipboard-write"] });
  await useSession(context, server, account);
  await context.addInitScript(RECORD);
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

async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newContext(size, account);
  return { context, page: await openPage(context, path) };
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

async function newPage(account: TestAccount, campaignId: string, title: string, type: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

type Picture = { id: string; width: number; height: number };

/** An upload through the route as `account`, for a picture a test needs before the page opens. */
async function uploaded(account: TestAccount, campaignId: string, pageId: string, bytes: Buffer): Promise<Picture> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages/${pageId}/images`, {
    method: "POST",
    headers: { "content-type": "image/png", origin: server.origin, "sec-fetch-site": "same-origin", cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: new Uint8Array(bytes),
  });
  if (res.status !== 200) throw new Error(`an upload answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { image: Picture }).image;
}

async function setCover(account: TestAccount, campaignId: string, pageId: string, cover: { image: string; x: number; y: number; description: string } | null): Promise<void> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/cover`, { cover });
  if (res.status !== 200) throw new Error(`a cover answered ${res.status}: ${await res.text()}`);
}

async function savedBody(account: TestAccount, campaignId: string, pageId: string, doc: unknown): Promise<void> {
  const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [pageId]);
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/body`, { baseRev: rows[0]!.body_rev, saveId: crypto.randomUUID(), doc, newLinks: {} });
  if (res.status !== 200) throw new Error(`a save answered ${res.status}: ${await res.text()}`);
}

/** A body save that mentions pages, each by a new handle. */
async function mentions(account: TestAccount, campaignId: string, pageId: string, targets: Array<{ id: string; title: string }>, words: { first: string; last: string } = { first: "Met ", last: " at the harbor." }): Promise<void> {
  const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [pageId]);
  const handles = targets.map(() => crypto.randomUUID());
  const content = targets.map((t, i) => ({ type: "paragraph", content: [{ type: "text", text: words.first }, { type: "pageMention", attrs: { link: handles[i], text: t.title } }, { type: "text", text: words.last }] }));
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/body`, { baseRev: rows[0]!.body_rev, saveId: crypto.randomUUID(), doc: { type: "doc", content }, newLinks: Object.fromEntries(targets.map((t, i) => [handles[i]!, t.id])) });
  if (res.status !== 200) throw new Error(`a save answered ${res.status}: ${await res.text()}`);
}

async function accountId(account: TestAccount): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
  return rows[0]!.id;
}

/** The page's stored cover, its point in ten-thousandths, or null. */
async function storedCover(pageId: string): Promise<{ image: string; x: number; y: number; description: string } | null> {
  const { rows } = await db.query<{ asset_id: string; focus_x: number; focus_y: number; description: string }>("select asset_id, focus_x, focus_y, description from asset_uses where page_id = $1 and part = 'cover'", [pageId]);
  const r = rows[0];
  return r === undefined ? null : { image: r.asset_id, x: r.focus_x, y: r.focus_y, description: r.description };
}

/**
 * A picture drawn by the test: four colored quarters around a white spot
 * at (0.3, 0.4), so a frame's crop shows in a screenshot. PNG.
 */
async function quarters(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  const spot = { x: 0.3 * width, y: 0.4 * height, r: Math.max(2, Math.min(width, height) * 0.06) };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const left = x < width / 2;
      const top = y < height / 2;
      let c = left ? (top ? [200, 70, 60] : [60, 150, 90]) : top ? [60, 110, 200] : [210, 170, 50];
      if (Math.hypot(x - spot.x, y - spot.y) <= spot.r) c = [250, 250, 250];
      raw[i] = c[0]!;
      raw[i + 1] = c[1]!;
      raw[i + 2] = c[2]!;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** The header's cover frame, by its kind: `side`, `across` or `whole`. */
function headerCover(page: Page): Locator {
  return page.locator("article [data-cover-frame]");
}

/** Whether the pencil on the header's cover is drawn whole: each point just inside its round edge is its own, where a frame that cut it off would leave the page behind it. */
function pencilWhole(page: Page): Promise<boolean> {
  return headerCover(page).locator("span:has(> svg)").evaluate((el) => {
    const badge = el as unknown as { getBoundingClientRect(): Rect; contains(other: unknown): boolean };
    const { document } = globalThis as unknown as { document: { elementFromPoint(x: number, y: number): unknown } };
    const { left, top, width } = badge.getBoundingClientRect();
    const middle = width / 2;
    return Array.from({ length: 16 }, (_, i) => (i * Math.PI) / 8).every((turn) => badge.contains(document.elementFromPoint(left + middle + (middle - 1) * Math.cos(turn), top + middle + (middle - 1) * Math.sin(turn))));
  });
}

/** Whether every cover picture on the page has loaded. */
async function coversLoaded(page: Page, selector = "img[data-cover]"): Promise<void> {
  await waitFor("the covers loaded", async () => {
    const shown = await page.locator(selector).evaluateAll((els) => els.map((el) => (el as unknown as { complete: boolean; naturalWidth: number }).complete && (el as unknown as { naturalWidth: number }).naturalWidth > 0));
    return (shown.length > 0 && shown.every(Boolean)) || null;
  });
}

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type El = { getBoundingClientRect(): Rect; textContent: string | null; getAttribute(name: string): string | null; tagName: string; closest(s: string): El | null; querySelectorAll(s: string): ArrayLike<El> };

/**
 * Every button or button-like link whose label runs to a second line,
 * which ux-pass.md's rule 11 forbids: its text's line boxes sit at more
 * than one height.
 */
function wrappedLabels(): string[] {
  type Range = { selectNodeContents(n: unknown): void; getClientRects(): ArrayLike<Rect> };
  type Walker = { nextNode(): unknown };
  const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<El>; createRange(): Range; createTreeWalker(root: unknown, show: number): Walker }; getComputedStyle(el: El): { display: string; visibility: string } };
  const problems: string[] = [];
  // The page's own controls and its sheets: a page's title in a list may run long and is cut with an ellipsis, and the
  // campaign's name in the index is two lines by design, so only buttons count.
  for (const el of Array.from(w.document.querySelectorAll("main button, main [role=button]"))) {
    const style = w.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const text = (el.textContent ?? "").trim();
    // So are a line that opens a part and says under its title what the part is about.
    if (text === "" || el.closest("[contenteditable=true], h2, h3") !== null) continue;
    // The label's text alone, since an icon beside it sits at its own height. A line box below another's bottom is a second line.
    const rects: Rect[] = [];
    const walker = w.document.createTreeWalker(el, 4);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const range = w.document.createRange();
      range.selectNodeContents(node);
      rects.push(...Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0));
    }
    if (rects.some((a) => rects.some((b) => b.top >= a.bottom - 1))) problems.push(`"${text.slice(0, 40)}" wraps`);
  }
  return problems;
}

/** The left edges of the names in a list's rows, which line up when each row keeps the avatar's slot. */
async function nameEdges(page: Page, nameSelector: string): Promise<number[]> {
  return page.locator(nameSelector).evaluateAll((els) => els.map((el) => Math.round((el as unknown as El).getBoundingClientRect().left * 2) / 2));
}

/** The screen's layout checks (section 8): no sideways overflow, no wrapped label, and on a phone no target under 44 px. */
async function layoutOk(page: Page, size: Size, name: string, opts: { shot?: boolean; targets?: boolean } = {}): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  if (opts.shot !== false) await shots.take(page, `covers-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await page.evaluate(wrappedLabels), [], `${name} at ${size.width} px`);
  if (size.phone && opts.targets !== false) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** A title of 80 characters. */
const LONG_TITLE = "Seraphine Ashgrove-Vellacourt, Keeper of the Drowned Lantern Archive at Saltmere";

describe("screens", () => {
  test("each shape's header and each list's avatar fit at 320, 360, 390, 768 and 1,280 px with a 3:4, a 4:1 and a 100 px picture and an 80-character title, and every row's name lines up with its neighbors'", async () => {
    assert.equal([...LONG_TITLE].length, 80);
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const home = await newPage(dm, campaign.id, "Session one", "session");
    const pictures = [await uploaded(dm, campaign.id, home.id, await quarters(600, 800)), await uploaded(dm, campaign.id, home.id, await quarters(1600, 400)), await uploaded(dm, campaign.id, home.id, await quarters(100, 100))];
    const names = ["3x4", "4x1", "100px"];
    // A page of each shape for each picture, and one of each with no cover, so a row without one keeps the slot.
    const pages: Array<{ id: string; type: string; picture: string }> = [];
    for (const type of ["person", "place", "item", "map"]) {
      for (const [i, p] of pictures.entries()) {
        const made = await newPage(dm, campaign.id, `${LONG_TITLE.slice(0, 77)} ${i + 1}`.slice(0, 80), type);
        await setCover(dm, campaign.id, made.id, { image: p.id, x: 0.3, y: 0.4, description: `The ${names[i]} picture` });
        pages.push({ id: made.id, type, picture: names[i]! });
      }
      await newPage(dm, campaign.id, `No cover ${type}`, type);
    }
    // Session one mentions Mira, whose short name keeps her line to one, then Ash, who has no cover, as the height a
    // mention's line keeps, then every person, so each person's page lists it in Linked from.
    const people = pages.filter((p) => p.type === "person");
    const mira = await newPage(dm, campaign.id, "Mira", "person");
    await setCover(dm, campaign.id, mira.id, { image: pictures[0]!.id, x: 0.3, y: 0.4, description: "" });
    const ash = await newPage(dm, campaign.id, "Ash", "person");
    await mentions(dm, campaign.id, home.id, [{ id: mira.id, title: "Mira" }, { id: ash.id, title: "Ash" }, ...people.map((p) => ({ id: p.id, title: "Seraphine" }))], { first: "Met ", last: "." });
    await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${home.id}/audience`, { audience: "party" });
    // Session one has a banner and Ash none, both read by the party, for Who knows what. Ash mentions the first person, who
    // so has two rows in Linked from, one with a cover and one without. Mira's Location is a Place with a cover, a field
    // chip. And a person with a cover and one without wait in the trash.
    await setCover(dm, campaign.id, home.id, { image: pictures[1]!.id, x: 0.3, y: 0.4, description: "" });
    await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${ash.id}/audience`, { audience: "party" });
    await mentions(dm, campaign.id, ash.id, [{ id: people[0]!.id, title: "Seraphine" }]);
    const place = pages.find((p) => p.type === "place")!;
    assert.equal((await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/properties`, { fields: { location: [{ pageId: place.id }] } })).status, 200);
    for (const [title, cover] of [["Gone with a cover", true], ["Gone without one", false]] as const) {
      const gone = await newPage(dm, campaign.id, title, "person");
      if (cover) await setCover(dm, campaign.id, gone.id, { image: pictures[0]!.id, x: 0.5, y: 0.5, description: "" });
      assert.ok((await api(dm, "DELETE", `/api/campaigns/${campaign.id}/pages/${gone.id}`)).status < 300);
    }

    for (const size of WIDTHS) {
      // A sign-in of its own for each width, so the session's 600 requests a minute cover each width's pages.
      const context = await newContext(size, { ...dm, cookie: await signInCookie(server, dm) });
      try {
        const page = await openPage(context, `/c/${campaign.id}`);
        for (const p of pages) {
          await page.goto(`${server.origin}/c/${campaign.id}/pages/${p.id}`);
          const frame = headerCover(page);
          await frame.waitFor({ timeout: 5_000 }).catch(async (err: unknown) => {
            await shots.take(page, `covers-missing-${p.type}-${p.picture}-${size.width}`);
            throw err;
          });
          await coversLoaded(page, "article img[data-cover]");
          const box = await frame.boundingBox();
          assert.ok(box);
          const wide = size.width >= 768;
          if (p.type === "person" || p.type === "item") {
            assert.equal(Math.round(box.width), wide ? 112 : 72, `a ${p.type}'s side at ${size.width}`);
            assert.equal(Math.round(box.height), wide ? 112 : 72);
          } else if (p.type === "place") {
            assert.ok(Math.abs(box.width / box.height - (wide ? 4 : 3)) < 0.02, `a banner's aspect at ${size.width}: ${box.width} × ${box.height}`);
          } else {
            const article = await page.locator("article").boundingBox();
            assert.ok(article && box.width <= article.width + 0.5, "a map's picture within the column");
            assert.ok(box.height <= size.height * 0.7 + 0.5, "and 70% of the window's height");
          }
          await headerCover(page).scrollIntoViewIfNeeded();
          assert.ok(await pencilWhole(page), `the pencil on a ${p.type}'s cover, whole at ${size.width}`);
          await layoutOk(page, size, `header-${p.type}-${p.picture}`, { shot: p.picture === "3x4" || size.width === 390 });
        }
        // Each type's list: every row keeps the slot, so the names line up.
        for (const slug of ["people", "places", "items", "maps"]) {
          await page.goto(`${server.origin}/c/${campaign.id}/${slug}`);
          await page.locator("main li").nth(3).waitFor();
          await coversLoaded(page, "main img[data-cover]");
          const edges = await nameEdges(page, "main li a > span:nth-child(2)");
          assert.ok(edges.length >= 4, `${slug} lists every page`);
          assert.equal(new Set(edges).size, 1, `${slug}'s names line up at ${size.width}: ${edges.join(", ")}`);
          await layoutOk(page, size, `list-${slug}`, { shot: slug === "people" || slug === "places" });
        }
        // A mention, the menu and a preview at Session one.
        await page.goto(`${server.origin}/c/${campaign.id}/pages/${home.id}`);
        // The editor's own view of each mention, once it has taken over from the body drawn without it.
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await page.locator(".hoard-editor .hoard-mention-link").first().waitFor();
        await coversLoaded(page, ".hoard-editor .hoard-mention-cover");
        const lines = await page.locator(".hoard-editor p").evaluateAll((els) => els.slice(0, 2).map((el) => (el as unknown as El).getBoundingClientRect().height));
        assert.equal(lines[0], lines[1], `a mention's avatar keeps its line's height: ${lines.join(" against ")} px`);
        assert.deepEqual(await page.locator(".hoard-mention-cover").evaluateAll((els) => [...new Set(els.map((el) => (el as unknown as El).getAttribute("alt")))]), [""], "a mention's avatar is decorative");
        // A mention is a link inside a sentence, which the 44 px rule leaves to the line's own height.
        await layoutOk(page, size, "mentions", { shot: size.phone, targets: false });
        await press(size, page.getByRole("button", { name: "Add text", exact: true }));
        await page.keyboard.type("@Se");
        const menu = page.getByRole("listbox", { name: "Pages" });
        await menu.getByRole("option").nth(2).waitFor();
        await coversLoaded(page, "[role=listbox] img[data-cover]");
        const menuEdges = await nameEdges(page, "[role=listbox] [role=option]:has([data-cover], [data-cover-slot]) > :nth-child(2)");
        assert.ok(menuEdges.length >= 3, "the menu lists the matches");
        assert.equal(new Set(menuEdges).size, 1, `the menu's names line up at ${size.width}: ${menuEdges.join(", ")}`);
        await layoutOk(page, size, "menu", { shot: size.width === 390 || size.width === 1280, targets: false });
        await page.keyboard.press("Escape");
        if (!size.phone) {
          // A preview: a portrait at 48 px beside the title, from the small file.
          await page.locator(".hoard-mention-link").first().hover();
          const card = page.getByRole("tooltip");
          await card.locator("img[data-cover]").waitFor();
          const avatar = await card.locator("img[data-cover]").boundingBox();
          assert.equal(Math.round(avatar?.width ?? 0), 48);
          assert.match((await card.locator("img[data-cover]").getAttribute("src")) ?? "", /\/small$/);
          assert.equal(await card.locator("img[data-cover]").getAttribute("alt"), "");
          await shots.take(page, `covers-preview-portrait-${size.width}`, { fullPage: false });
          await page.mouse.move(0, 0);
        }

        // Linked from: a row with a cover and one without, their names lined up.
        await page.goto(`${server.origin}/c/${campaign.id}/pages/${people[0]!.id}`);
        await page.getByText(/Linked from 2 pages/i).first().waitFor();
        const linkedEdges = await nameEdges(page, "aside li > a:has(> :first-child > [data-cover], > :first-child > [data-cover-slot]) > :nth-child(2)");
        assert.equal(linkedEdges.length, 2);
        assert.equal(new Set(linkedEdges).size, 1, `Linked from's names line up at ${size.width}: ${linkedEdges.join(", ")}`);
        await layoutOk(page, size, "linked-from", { shot: size.width === 390 });

        // A pages field's chip: the Place's cover before its name, the line kept.
        await page.goto(`${server.origin}/c/${campaign.id}/pages/${mira.id}`);
        await detailsOf(page);
        const chip = page.locator("a:has(img.hoard-mention-cover)").filter({ hasText: "Seraphine" });
        await chip.waitFor();
        await coversLoaded(page, "a img.hoard-mention-cover");
        const chipBox = await chip.boundingBox();
        assert.ok(chipBox && chipBox.height <= 44.5, `the chip's line keeps its height at ${size.width}`);
        await layoutOk(page, size, "field-chip", { shot: size.width === 390 });

        // Who knows what: the party's pages, one with a cover and one without.
        await page.goto(`${server.origin}/c/${campaign.id}/who-knows-what`);
        await page.getByRole("region", { name: "The party", exact: true }).getByRole("listitem").nth(1).waitFor();
        await coversLoaded(page, "main img[data-cover]");
        const knowsEdges = await nameEdges(page, "main li a > span:nth-child(2)");
        assert.ok(knowsEdges.length >= 2);
        assert.equal(new Set(knowsEdges).size, 1, `Who knows what's names line up at ${size.width}: ${knowsEdges.join(", ")}`);
        await layoutOk(page, size, "who-knows-what", { shot: size.width === 390 || size.width === 1280 });

        // The trash: a page with a cover and one without.
        await page.goto(`${server.origin}/c/${campaign.id}/trash`);
        await page.locator("main li").nth(1).waitFor();
        await coversLoaded(page, "main img[data-cover]");
        const trashEdges = await nameEdges(page, "main li a > span:nth-child(2)");
        assert.equal(trashEdges.length, 2);
        assert.equal(new Set(trashEdges).size, 1, `the trash's names line up at ${size.width}: ${trashEdges.join(", ")}`);
        await layoutOk(page, size, "trash", { shot: size.width === 390 });
      } finally {
        await done(context);
      }
    }
  });
});

/** The dialog the sheet opens in, by its title. */
function sheet(page: Page, name: string): Locator {
  return page.getByRole("dialog", { name });
}

/** The marker's name, which says where the part to center is. */
function markerAt(x: number, y: number): RegExp {
  return new RegExp(`^Center of the cover, ${x}% across, ${y}% down$`);
}

/** The page's own menu's **Add a cover**. */
async function addCover(page: Page, size: Size): Promise<Locator> {
  await press(size, page.getByRole("button", { name: "Page actions" }));
  const add = page.getByRole("group", { name: "Page actions" }).getByRole("button", { name: "Add a cover…", exact: true });
  await add.waitFor();
  return add;
}

/** The cover's own menu, opened by a tap on the cover. */
async function coverMenu(page: Page, size: Size): Promise<Locator> {
  await press(size, page.getByRole("button", { name: "Cover", exact: true }));
  const menu = page.getByRole("group", { name: "Cover", exact: true });
  await menu.getByRole("button", { name: "Remove cover" }).waitFor();
  return menu;
}

/** The marker's place in its frame, as fractions. */
async function markerPlace(page: Page): Promise<{ x: number; y: number }> {
  const frame = await page.locator("[data-cover-move]").boundingBox();
  const marker = await page.getByRole("button", { name: /^Center of the cover/ }).boundingBox();
  assert.ok(frame && marker);
  return { x: (marker.x + marker.width / 2 - frame.x) / frame.width, y: (marker.y + marker.height / 2 - frame.y) / frame.height };
}

/** The words a control's `aria-describedby` names, or null when it names none. */
async function describedBy(target: Locator): Promise<string | null> {
  return target.evaluate((el) => {
    const ids = (el as unknown as El).getAttribute("aria-describedby");
    const doc = (globalThis as unknown as { document: { getElementById(id: string): El | null } }).document;
    return ids === null ? null : ids.split(" ").map((id) => doc.getElementById(id)?.textContent ?? "").join(" ");
  });
}

/**
 * What Chrome's accessibility tree, which a screen reader reads, holds: the
 * description it computes for the button named `button`, and whether
 * `words` stand anywhere as text of their own, which browse mode reads
 * again.
 */
async function readAloud(page: Page, button: string, words: string): Promise<{ description: string | null; asText: boolean }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const named = await cdp.send("Accessibility.queryAXTree", { nodeId: root.nodeId, accessibleName: button, role: "button" });
    const text = await cdp.send("Accessibility.queryAXTree", { nodeId: root.nodeId, accessibleName: words, role: "StaticText" });
    const description = named.nodes.find((n) => !n.ignored)?.description?.value;
    return { description: typeof description === "string" ? description : null, asText: text.nodes.some((n) => !n.ignored) };
  } finally {
    await cdp.detach();
  }
}

/** What has the focus, as its tag and its name: `BUTTON Cover`, `H2 Move`. */
async function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = (globalThis as unknown as { document: { activeElement: El | null } }).document.activeElement;
    return el === null ? "none" : `${el.tagName} ${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim()}`;
  });
}

/** Waits until the focus is on what `name` matches. */
async function focusOn(page: Page, name: string | RegExp): Promise<void> {
  await waitFor(`the focus on ${name}`, async () => {
    const now = await focused(page);
    return (typeof name === "string" ? now === name : name.test(now)) || null;
  }, 5_000).catch(async (err: unknown) => {
    throw new Error(`${(err as Error).message}, but it is on ${await focused(page)}`);
  });
}

/** Two frames, by which React has drawn what an event changed. */
async function frames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const raf = (globalThis as unknown as { requestAnimationFrame(f: () => void): number }).requestAnimationFrame;
    return new Promise<void>((resolve) => raf(() => raf(() => resolve())));
  });
}

/** A move within the app, as a link would make it, so a preview the tab holds stays. */
async function goWithin(page: Page, to: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, to);
}

/** A paste of HTML into the open sheet, as the browser delivers one. */
async function pasteInto(target: Locator, html: string): Promise<void> {
  await target.evaluate((el, html) => {
    const dom = globalThis as unknown as { DataTransfer: new () => { setData(t: string, d: string): void }; ClipboardEvent: new (t: string, i: object) => unknown };
    const dt = new dom.DataTransfer();
    dt.setData("text/html", html);
    (el as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, html);
}

const DESCRIBE = "Describe this image for someone who can't see it";

describe("Add a cover, Move, Description and Undo", () => {
  for (const size of WIDTHS) {
    test(`a DM adds a cover from a file, cancelling one upload, moves its part to center by ${size.phone ? "tap" : "drag"} and the arrow keys with the previews in their masks, describes it, removes it and undoes that, each screen fitting at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Mira" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "Mira Vell", "person");
      const harbor = await uploaded(dm, campaign.id, made.id, await quarters(640, 480));
      await savedBody(dm, campaign.id, made.id, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "The harbor." }] }, { type: "image", attrs: { asset: harbor.id, alt: "The harbor at dusk" } }] });
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await press(size, await addCover(page, size));
        const add = sheet(page, "Add a cover");
        await add.getByRole("button", { name: "Choose a picture" }).waitFor();
        await add.getByText("JPEG, PNG, WebP or GIF, up to 10 MB.").waitFor();
        await add.getByText("Or use one from this page").waitFor();
        await add.getByRole("button", { name: "The harbor at dusk" }).locator("img").evaluate((img) => (img as unknown as { decode(): Promise<void> }).decode());
        await add.getByLabel("Paste a picture's address").waitFor();
        await layoutOk(page, size, "sheet");

        // An upload held on its way shows the picture with Uploading… and Cancel, which ends it.
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        await page.route("**/pages/*/images", async (route) => {
          await held;
          await route.continue().catch(() => undefined);
        });
        await add.locator('input[type="file"]').setInputFiles({ name: "mira.png", mimeType: "image/png", buffer: await quarters(900, 1200) });
        await add.getByText("Uploading…").waitFor();
        await layoutOk(page, size, "uploading");
        await press(size, add.getByRole("button", { name: "Cancel" }));
        await add.getByRole("button", { name: "Choose a picture" }).waitFor();
        release();
        await page.unrouteAll();
        await sleep(100);
        assert.equal(await sheet(page, "Move").count(), 0, "a cancelled upload's late answer opens nothing");

        // The address field's refusal before sending, a fetch held on its way, and a fetch the server refuses (M4B4-FABLE-9).
        const typed = add.getByLabel("Paste a picture's address");
        await typed.fill("pictures.example.com/mira.png");
        await press(size, add.getByRole("button", { name: "Add", exact: true }));
        await add.getByText("Paste a whole address that starts with https://").waitFor();
        await layoutOk(page, size, "address-refused");
        let releaseFetch!: () => void;
        const heldFetch = new Promise<void>((resolve) => (releaseFetch = resolve));
        await page.route("**/images/fetch", async (route) => {
          await heldFetch;
          await route.continue().catch(() => undefined);
        });
        await typed.fill(stub.picture("pictures.example.com", `/mira-${size.width}.png`, await quarters(600, 800)));
        await press(size, add.getByRole("button", { name: "Add", exact: true }));
        await add.getByText("Fetching the image…").waitFor();
        assert.equal(await add.locator("img").count(), 0, "the device never loads the address");
        await layoutOk(page, size, "fetching");
        await press(size, add.getByRole("button", { name: "Cancel" }));
        await add.getByRole("button", { name: "Choose a picture" }).waitFor();
        releaseFetch();
        await page.unrouteAll();
        // The cancelled fetch, released above, still reaches the server, which holds the account's one fetch slot until it
        // unwinds, so this fetch can meet 503 busy, which the sheet asks again as the editor does (D-261218-13).
        await typed.fill("https://pictures.example.com/missing.png");
        await press(size, add.getByRole("button", { name: "Add", exact: true }));
        await add.getByText("That address didn't give an image the server could fetch. Download the image and upload it instead.").waitFor();
        await layoutOk(page, size, "fetch-refused");
        await sleep(100);
        assert.equal(await sheet(page, "Move").count(), 0, "a cancelled fetch's late answer opens nothing");

        await add.locator('input[type="file"]').setInputFiles({ name: "mira.png", mimeType: "image/png", buffer: await quarters(900, 1200) });
        const move = sheet(page, "Move");
        await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
        await move.getByText("Drag or tap the part to center.").waitFor();
        await coversLoaded(page, "[data-cover-preview]");
        const masks = await page.locator("[data-cover-preview]").evaluateAll((els) => els.map((el) => ({ kind: (el as unknown as El).getAttribute("data-cover-preview"), radius: (globalThis as unknown as { getComputedStyle(e: unknown): { borderTopLeftRadius: string } }).getComputedStyle(el).borderTopLeftRadius })));
        assert.deepEqual(masks.map((m) => m.kind), ["header", "list"]);
        assert.ok(masks.every((m) => m.radius === "50%"), `a person's previews are round: ${JSON.stringify(masks)}`);
        await move.getByText("In the header").waitFor();
        await move.getByText("In lists").waitFor();
        await layoutOk(page, size, "move");

        // A tap or a drag puts the part to center, and the arrow keys move it by 1%, or 10% with Shift.
        const frame = page.locator("[data-cover-move]");
        const box = (await frame.boundingBox())!;
        if (size.phone) {
          await frame.tap({ position: { x: box.width * 0.25, y: box.height * 0.75 } });
          await move.getByRole("button", { name: markerAt(25, 75) }).waitFor();
        } else {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5 + 10, { steps: 2 });
          await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.75, { steps: 6 });
          await page.mouse.up();
          await move.getByRole("button", { name: markerAt(25, 75) }).waitFor();
        }
        const at = await markerPlace(page);
        assert.ok(Math.abs(at.x - 0.25) < 0.02 && Math.abs(at.y - 0.75) < 0.02, `the marker stands where it was put: ${JSON.stringify(at)}`);
        const listBefore = await page.locator('[data-cover-preview="list"]').evaluate((el) => (el as unknown as { style: { objectPosition: string } }).style.objectPosition);
        await move.getByRole("button", { name: /^Center of the cover/ }).focus();
        await page.keyboard.press("ArrowRight");
        await move.getByRole("button", { name: markerAt(26, 75) }).waitFor();
        await page.keyboard.press("Shift+ArrowUp");
        await page.keyboard.press("Shift+ArrowUp");
        await move.getByRole("button", { name: markerAt(26, 55) }).waitFor();
        const listAfter = await page.locator('[data-cover-preview="list"]').evaluate((el) => (el as unknown as { style: { objectPosition: string } }).style.objectPosition);
        assert.notEqual(listAfter, listBefore, "the list's preview follows the part to center");
        // A 3:4 picture in a square frame cannot move across, so a point off the middle across sits off center.
        assert.ok(await move.getByText("The picture can't move further this way, so this part sits off center.").isVisible());
        await move.getByLabel("Describe this image for someone who can't see it").fill("Mira at the harbor");
        await shots.take(page, `covers-move-moved-${size.width}`, { fullPage: false });
        await press(size, move.getByRole("button", { name: "Save" }));
        await waitFor("the sheet shut", async () => (await move.count()) === 0 || null);
        await headerCover(page).waitFor();
        assert.deepEqual(await storedCover(made.id), { image: (await storedCover(made.id))!.image, x: 2_600, y: 5_500, description: "Mira at the harbor" });
        assert.equal(await headerCover(page).locator("img").getAttribute("alt"), "Mira at the harbor");
        // The button's name says what it opens, and its description is the picture's, since a button's picture is not read.
        assert.equal(await describedBy(page.getByRole("button", { name: "Cover", exact: true })), "Mira at the harbor");
        // Read once, as the button's description, and never again as words of their own in browse mode (COV2-OPUS-14).
        assert.deepEqual(await readAloud(page, "Cover", "Mira at the harbor"), { description: "Mira at the harbor", asText: false });
        const srcset = (await headerCover(page).locator("img").getAttribute("srcset")) ?? "";
        assert.match(srcset, /\/small \d+w, .*\/full 900w$/, "the header lists the small and full files by width");
        await coversLoaded(page, "article img[data-cover]");
        await layoutOk(page, size, "header-set");

        // The cover's menu, Description alone, then Remove cover with Undo.
        const menu = await coverMenu(page, size);
        for (const name of ["Change cover…", "Move…", "Description…", "Remove cover"]) await menu.getByRole("button", { name, exact: true }).waitFor();
        await layoutOk(page, size, "cover-menu");
        await press(size, menu.getByRole("button", { name: "Description…", exact: true }));
        const describe = sheet(page, "Description");
        const field = describe.getByLabel("Describe this image for someone who can't see it");
        assert.equal(await field.inputValue(), "Mira at the harbor");
        await field.fill("Mira, harbormaster, at dusk");
        await layoutOk(page, size, "description");
        await press(size, describe.getByRole("button", { name: "Save" }));
        await waitFor("the description saved", async () => (await storedCover(made.id))?.description === "Mira, harbormaster, at dusk" || null);
        const before = await storedCover(made.id);

        await press(size, (await coverMenu(page, size)).getByRole("button", { name: "Remove cover" }));
        const removed = page.getByRole("status").filter({ hasText: "Cover removed." });
        await removed.getByRole("button", { name: "Undo" }).waitFor();
        assert.equal(await headerCover(page).count(), 0);
        assert.equal(await storedCover(made.id), null);
        await layoutOk(page, size, "removed");
        await press(size, removed.getByRole("button", { name: "Undo" }));
        await page.getByRole("status").filter({ hasText: "Cover is back." }).waitFor();
        await headerCover(page).waitFor();
        assert.deepEqual(await storedCover(made.id), before, "Undo sets the cover removed, its point and description alike");
      } finally {
        await done(context);
      }
    });
  }
});

describe("offline, a paste, a refusal and a preview", () => {
  test("offline the cover's controls say why, a paste of Hoard's own copy takes that image, a cover whose image went refuses its Undo with words, and a preview shows the cover with no controls", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, bree.email, "player");
    const made = await newPage(dm, campaign.id, "The Docks", "place");
    const harbor = await uploaded(dm, campaign.id, made.id, await quarters(1600, 400));
    const lone = await uploaded(dm, campaign.id, made.id, await quarters(400, 400));
    await savedBody(dm, campaign.id, made.id, { type: "doc", content: [{ type: "image", attrs: { asset: harbor.id, alt: "The quay at noon" } }] });
    await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${made.id}/audience`, { audience: "chosen", readers: [await accountId(bree)] });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await context.setOffline(true);
      const add = await addCover(page, LAPTOP);
      assert.equal(await add.getAttribute("aria-disabled"), "true");
      // Off but not disabled, so a tap still says why: Playwright waits on aria-disabled unless forced.
      await add.click({ force: true });
      await page.getByText("You can change the cover once you're back online.").waitFor();
      assert.equal(await sheet(page, "Add a cover").count(), 0, "offline nothing opens");
      await shots.take(page, "covers-offline-add-1280", { fullPage: false });
      await context.setOffline(false);
      await page.getByRole("button", { name: "Page actions" }).click();

      // A paste of Hoard's own copy of the body's image takes that image by its ID, with its description.
      await (await addCover(page, LAPTOP)).click();
      const sheetAdd = sheet(page, "Add a cover");
      await sheetAdd.getByRole("button", { name: "Choose a picture" }).waitFor();
      await sheetAdd.evaluate((el, html) => {
        const dom = globalThis as unknown as { DataTransfer: new () => { setData(t: string, d: string): void }; ClipboardEvent: new (t: string, i: object) => unknown };
        const dt = new dom.DataTransfer();
        dt.setData("text/html", html);
        (el as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }, `<img data-hoard-image="${harbor.id}" data-hoard-campaign="${campaign.id}" data-hoard-owner="dms" alt="The quay at noon">`);
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      assert.equal(await move.getByLabel("Describe this image for someone who can't see it").inputValue(), "The quay at noon");
      const masks = await page.locator("[data-cover-preview]").evaluateAll((els) => els.map((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { borderTopLeftRadius: string } }).getComputedStyle(el).borderTopLeftRadius));
      assert.deepEqual(masks, ["8px", "6px"], "a banner's previews: its frame's corners and a list's");
      await move.getByRole("button", { name: "Save" }).click();
      await waitFor("the pasted cover", async () => (await storedCover(made.id))?.image === harbor.id || null);
      await headerCover(page).waitFor();

      // Offline, the cover's menu says why too.
      await context.setOffline(true);
      const menu = await coverMenu(page, LAPTOP);
      for (const name of ["Change cover…", "Move…", "Description…", "Remove cover"]) assert.equal(await menu.getByRole("button", { name, exact: true }).getAttribute("aria-disabled"), "true", name);
      await menu.getByRole("button", { name: "Move…", exact: true }).click({ force: true });
      await menu.getByText("You can change the cover once you're back online.").waitFor();
      assert.equal(await sheet(page, "Move").count(), 0, "offline nothing opens");
      await shots.take(page, "covers-offline-menu-1280", { fullPage: false });
      await context.setOffline(false);
      await page.getByRole("button", { name: "Cover", exact: true }).click();

      // A cover whose image went since: Undo after its removal says the picture isn't available.
      await setCover(dm, campaign.id, made.id, { image: lone.id, x: 0.5, y: 0.5, description: "" });
      await page.reload();
      await headerCover(page).waitFor();
      await (await coverMenu(page, LAPTOP)).getByRole("button", { name: "Remove cover" }).click();
      const removed = page.getByRole("status").filter({ hasText: "Cover removed." });
      await removed.getByRole("button", { name: "Undo" }).waitFor();
      await db.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [lone.id]);
      await db.query("select hoard_sweep_images($1)", [campaign.id]);
      await removed.getByRole("button", { name: "Undo" }).click();
      await page.getByRole("status").filter({ hasText: "That picture isn't available to this page. Choose another." }).waitFor();
      assert.equal(await storedCover(made.id), null);
      await shots.take(page, "covers-refused-1280", { fullPage: false });

      // Preview as Bree: the cover she would see, with the preview in its address, and no control.
      await setCover(dm, campaign.id, made.id, { image: harbor.id, x: 0.2, y: 0.5, description: "The quay at noon" });
      await page.reload();
      await headerCover(page).waitFor();
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByRole("button", { name: "Preview as", exact: true }).click();
      await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: "Preview as Bree", exact: true }).click();
      await waitFor("the previewed cover", async () => /[?&]preview=/.test((await headerCover(page).locator("img").getAttribute("src").catch(() => null)) ?? "") || null);
      const srcset = (await headerCover(page).locator("img").getAttribute("srcset")) ?? "";
      assert.ok(srcset.split(", ").every((entry) => /[?&]preview=[0-9a-f-]{36} \d+w$/.test(entry)), srcset);
      assert.equal(await page.getByRole("button", { name: "Cover", exact: true }).count(), 0, "the cover is the picture alone");
      assert.equal(await page.getByRole("button", { name: "Page actions" }).count(), 0, "a preview has no menu");
      await coversLoaded(page, "article img[data-cover]");
      await shots.take(page, "covers-preview-as-bree-1280", { fullPage: false });
      // And in a list, still previewing: every avatar's address names Bree too.
      await goWithin(page, `/c/${campaign.id}/places`);
      await page.locator(`main img[data-cover="${harbor.id}"]`).waitFor();
      const avatars = await page.locator("main img[data-cover]").evaluateAll((els) => els.map((el) => (el as unknown as El).getAttribute("src") ?? ""));
      assert.ok(avatars.length > 0 && avatars.every((src) => /\/small\?preview=[0-9a-f-]{36}$/.test(src)), avatars.join(", "));
    } finally {
      await done(context);
    }
  });

  test("a banner keeps its 3:1 frame at 752, 760 and 767 px, where a cap of 240 px would have cut it (FABLE-14)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "The Docks", "place");
    const picture = await uploaded(dm, campaign.id, made.id, await quarters(1600, 400));
    await setCover(dm, campaign.id, made.id, { image: picture.id, x: 0.3, y: 0.4, description: "" });
    for (const width of [752, 760, 767, 768]) {
      const { context, page } = await open({ width, height: 900, phone: false }, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await headerCover(page).waitFor();
        const box = await headerCover(page).boundingBox();
        assert.ok(box);
        assert.ok(Math.abs(box.width / box.height - (width < 768 ? 3 : 4)) < 0.02, `${width} px: ${box.width} × ${box.height}`);
      } finally {
        await done(context);
      }
    }
  });
});

/** A page of a campaign of its own whose body shows one picture, for the sheet's tests. */
async function pageWithPicture(type = "person"): Promise<{ dm: TestAccount; campaignId: string; pageId: string; picture: Picture }> {
  const dm = await signedUpAccount(server, { displayName: "Mira" });
  const campaign = await newCampaign(server, dm, "Lanterns of Vel");
  const made = await newPage(dm, campaign.id, "Mira Vell", type);
  const picture = await uploaded(dm, campaign.id, made.id, await quarters(640, 480));
  await savedBody(dm, campaign.id, made.id, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "The harbor." }] }, { type: "image", attrs: { asset: picture.id, alt: "The harbor at dusk" } }] });
  return { dm, campaignId: campaign.id, pageId: made.id, picture };
}

/** A request the test holds until it lets it go. */
function held(): { wait: Promise<void>; go: () => void } {
  let go!: () => void;
  const wait = new Promise<void>((resolve) => (go = resolve));
  return { wait, go };
}

describe("round 1's fixes: the sheet, the header and the preview card", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`a ${size.phone ? "tap" : "click"} in the sheet's rim keeps it and its pick, ${size.phone ? "" : "a selection dragged out of it keeps it too, "}and one on the backdrop closes it, the focus back on Page actions, at ${size.width} px (COV2-FABLE-1)`, async () => {
      const { dm, campaignId, pageId } = await pageWithPicture();
      const { context, page } = await open(size, `/c/${campaignId}/pages/${pageId}`, dm);
      try {
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await press(size, await addCover(page, size));
        await press(size, sheet(page, "Add a cover").getByRole("button", { name: "The harbor at dusk" }));
        const move = sheet(page, "Move");
        await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
        await move.getByLabel(DESCRIBE).fill("Mira at the harbor");
        const box = (await move.boundingBox())!;
        // The rim: inside the sheet's box, in its padding, at its top corners, where the dialog's own padding was.
        for (const at of [{ x: box.x + 6, y: box.y + 6 }, { x: box.x + box.width - 6, y: box.y + 6 }]) {
          if (size.phone) await page.touchscreen.tap(at.x, at.y);
          else await page.mouse.click(at.x, at.y);
          await frames(page);
          assert.equal(await move.count(), 1, `a press at ${at.x}, ${at.y} keeps the sheet`);
        }
        assert.equal(await move.getByLabel(DESCRIBE).inputValue(), "Mira at the harbor", "and its pick");
        await shots.take(page, `covers-rim-kept-${size.width}`, { fullPage: false });
        if (!size.phone) {
          // A selection begun on the hint and let go on the backdrop is no press on the backdrop.
          const hint = (await move.getByText("Drag or tap the part to center.").boundingBox())!;
          await page.mouse.move(hint.x + 4, hint.y + hint.height / 2);
          await page.mouse.down();
          // The backdrop beside the dialog, which stands in the window's middle.
          const beside = { x: box.x - 40, y: box.y + 40 };
          await page.mouse.move(beside.x, beside.y, { steps: 4 });
          await page.mouse.up();
          await frames(page);
          assert.equal(await move.count(), 1, "a selection dragged out keeps the sheet");
          await page.mouse.click(beside.x, beside.y);
        } else {
          await page.touchscreen.tap(box.x + box.width / 2, box.y - 30);
        }
        await waitFor("the backdrop closed the sheet", async () => (await move.count()) === 0 || null);
        await focusOn(page, "BUTTON Page actions");
        assert.equal(await storedCover(pageId), null, "and set nothing");
      } finally {
        await done(context);
      }
    });
  }

  test("a cancelled upload whose drawing ends after a second picture started leaves the second uploading, with its Cancel (COV2-ASTRA-01)", async () => {
    const { dm, campaignId, pageId } = await pageWithPicture();
    const { context, page } = await open(LAPTOP, `/c/${campaignId}/pages/${pageId}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      // The browser draws a picture before it goes, a step no abort reaches: picture A's drawing waits for the test.
      await page.evaluate(() => {
        const w = globalThis as unknown as Record<string, unknown> & { createImageBitmap: (...a: unknown[]) => Promise<unknown>; File: new () => unknown };
        const real = w.createImageBitmap.bind(w);
        let go!: () => void;
        w.__drawing = new Promise<void>((resolve) => (go = resolve));
        w.__drawingGo = go;
        w.__drawn = false;
        w.createImageBitmap = async (source: unknown, ...rest: unknown[]) => {
          if (!(source instanceof w.File && (source as { name: string }).name === "a.png")) return real(source, ...rest);
          await w.__drawing;
          try {
            return await real(source, ...rest);
          } finally {
            w.__drawn = true;
          }
        };
      });
      const b = held();
      let sent = 0;
      await page.route("**/pages/*/images", async (route) => {
        sent += 1;
        await b.wait;
        await route.continue().catch(() => undefined);
      });
      await (await addCover(page, LAPTOP)).click();
      const add = sheet(page, "Add a cover");
      await add.locator('input[type="file"]').setInputFiles({ name: "a.png", mimeType: "image/png", buffer: await quarters(900, 1200) });
      await add.getByText("Uploading…").waitFor();
      await add.getByRole("button", { name: "Cancel" }).click();
      await add.getByRole("button", { name: "Choose a picture" }).waitFor();
      await add.locator('input[type="file"]').setInputFiles({ name: "b.png", mimeType: "image/png", buffer: await quarters(1200, 400) });
      await add.getByText("Uploading…").waitFor();
      await waitFor("B's upload sent", () => sent === 1 || null);
      // A's drawing ends now, and its upload, its signal long aborted, answers nothing.
      await page.evaluate(() => (globalThis as unknown as { __drawingGo: () => void }).__drawingGo());
      await waitFor("A drawn", () => page.evaluate(() => (globalThis as unknown as { __drawn: boolean }).__drawn) || null);
      await sleep(300);
      assert.ok(await add.getByText("Uploading…").isVisible(), "B is still on its way");
      assert.ok(await add.getByRole("button", { name: "Cancel" }).isVisible(), "with its Cancel");
      assert.equal(sent, 1, "A sent nothing");
      b.go();
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      const frame = (await page.locator("[data-cover-move]").boundingBox())!;
      assert.ok(Math.abs(frame.width / frame.height - 3) < 0.05, `B, the 3:1 picture, is the one in Move: ${frame.width} × ${frame.height}`);
      await page.unrouteAll();
    } finally {
      await done(context);
    }
  });

  test("Hoard's copy of an image from another page's editor pastes into the sheet as that image, its size read from its file, and that read answering after a tile was picked changes nothing (COV2-FABLE-3, COV2-FABLE-4, COV2-FABLE-7)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const archive = await newPage(dm, campaign.id, "The archive", "lore");
    const chart = await uploaded(dm, campaign.id, archive.id, await quarters(1200, 400));
    await savedBody(dm, campaign.id, archive.id, { type: "doc", content: [{ type: "image", attrs: { asset: chart.id, alt: "The archive's chart" } }] });
    const docks = await newPage(dm, campaign.id, "The Docks", "place");
    const quay = await uploaded(dm, campaign.id, docks.id, await quarters(640, 480));
    await savedBody(dm, campaign.id, docks.id, { type: "doc", content: [{ type: "image", attrs: { asset: quay.id, alt: "The quay at noon" } }] });

    // The editor's own copy of its image node, as ProseMirror writes it.
    let html: string;
    {
      const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${archive.id}`, dm);
      try {
        const editor = page.getByRole("textbox", { name: "Page text" });
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await editor.locator(".hoard-image-picture").click();
        html = await editor.evaluate((el) => {
          const dom = globalThis as unknown as { DataTransfer: new () => { getData(t: string): string }; ClipboardEvent: new (t: string, i: object) => unknown };
          const dt = new dom.DataTransfer();
          (el as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(new dom.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }));
          return dt.getData("text/html");
        });
      } finally {
        await done(context);
      }
    }
    assert.match(html, new RegExp(`data-hoard-image="${chart.id}"`), html);

    // A tab of its own, so the chart's file is in no cache and its read waits for the test.
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${docks.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const read = held();
      let reads = 0;
      await page.route(`**/images/${chart.id}/full*`, async (route) => {
        reads += 1;
        await read.wait;
        await route.continue().catch(() => undefined);
      });
      await (await addCover(page, LAPTOP)).click();
      const add = sheet(page, "Add a cover");
      await add.getByRole("button", { name: "Choose a picture" }).waitFor();
      await pasteInto(add, html);
      await waitFor("the chart's file read", () => reads === 1 || null);
      await add.getByRole("button", { name: "The quay at noon" }).click();
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      const answered = page.waitForResponse((res) => res.url().includes(`/images/${chart.id}/full`));
      read.go();
      await answered;
      await sleep(300);
      assert.equal(await move.getByLabel(DESCRIBE).inputValue(), "The quay at noon", "the tile picked since stays");
      await page.unrouteAll();
      await move.getByRole("button", { name: "Cancel" }).click();
      await waitFor("the sheet shut", async () => (await move.count()) === 0 || null);

      // The paste alone: the chart, which this page does not list, opens Move at its own size, with its description.
      await (await addCover(page, LAPTOP)).click();
      await sheet(page, "Add a cover").getByRole("button", { name: "Choose a picture" }).waitFor();
      await pasteInto(sheet(page, "Add a cover"), html);
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      assert.equal(await move.getByLabel(DESCRIBE).inputValue(), "The archive's chart");
      const frame = (await page.locator("[data-cover-move]").boundingBox())!;
      assert.ok(Math.abs(frame.width / frame.height - 3) < 0.05, `the chart's own shape: ${frame.width} × ${frame.height}`);
      await move.getByRole("button", { name: "Save" }).click();
      await waitFor("the chart as the cover", async () => (await storedCover(docks.id))?.image === chart.id || null);
    } finally {
      await done(context);
    }
  });

  test("a save the sheet left behind keeps Add a cover from opening a second sheet until it answers, and a picture gone before its save takes the sheet back to the pick (COV2-ASTRA-02, COV2-FABLE-7)", async () => {
    const { dm, campaignId, pageId } = await pageWithPicture();
    const { context, page } = await open(LAPTOP, `/c/${campaignId}/pages/${pageId}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      await sheet(page, "Add a cover").getByRole("button", { name: "The harbor at dusk" }).click();
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      const write = held();
      await page.route("**/pages/*/cover", async (route) => {
        await write.wait;
        await route.continue().catch(() => undefined);
      });
      await move.getByRole("button", { name: "Save" }).click();
      await move.getByRole("button", { name: "Cancel" }).click();
      await waitFor("the sheet shut", async () => (await move.count()) === 0 || null);
      const add = await addCover(page, LAPTOP);
      assert.equal(await add.getAttribute("aria-busy"), "true");
      await add.click();
      await frames(page);
      assert.equal(await page.getByRole("dialog").count(), 0, "no second sheet opens while the first one's save is out");
      write.go();
      await headerCover(page).waitFor();
      await frames(page);
      assert.equal(await page.getByRole("dialog").count(), 0);
      await page.unrouteAll();

      // A picture uploaded for the cover and swept before its save: the route refuses it, and the sheet goes back to the pick.
      await (await coverMenu(page, LAPTOP)).getByRole("button", { name: "Change cover" }).click();
      const change = sheet(page, "Change cover");
      const upload = page.waitForResponse((res) => res.request().method() === "POST" && /\/images$/.test(new URL(res.url()).pathname));
      await change.locator('input[type="file"]').setInputFiles({ name: "gone.png", mimeType: "image/png", buffer: await quarters(500, 500) });
      const gone = ((await (await upload).json()) as { image: Picture }).image;
      await sheet(page, "Move").getByRole("button", { name: markerAt(50, 50) }).waitFor();
      await db.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [gone.id]);
      await db.query("select hoard_sweep_images($1)", [campaignId]);
      await sheet(page, "Move").getByRole("button", { name: "Save" }).click();
      await change.getByRole("button", { name: "Choose a picture" }).waitFor();
      await change.getByText("That picture isn't available to this page. Choose another.").waitFor();
      await focusOn(page, "H2 Change cover");
      await shots.take(page, "covers-refused-pick-1280", { fullPage: false });
      await page.keyboard.press("Escape");
      await focusOn(page, "BUTTON Cover");
    } finally {
      await done(context);
    }
  });

  test("the cover's menu and its sheet go with the cover when another tab removes it, and neither comes back by itself with a new cover (COV2-OPUS-8)", async () => {
    const { dm, campaignId, pageId, picture } = await pageWithPicture();
    await setCover(dm, campaignId, pageId, { image: picture.id, x: 0.5, y: 0.5, description: "" });
    const { context, page } = await open(LAPTOP, `/c/${campaignId}/pages/${pageId}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      // The page reads again as its tab shows again, as after a change made elsewhere.
      const readAgain = async () => {
        const read = page.waitForResponse((res) => res.request().method() === "GET" && new URL(res.url()).pathname.endsWith(`/pages/${pageId}`));
        await page.evaluate(() => {
          const g = globalThis as unknown as { document: { dispatchEvent(e: unknown): boolean }; Event: new (t: string) => unknown };
          g.document.dispatchEvent(new g.Event("visibilitychange"));
        });
        await read;
        await frames(page);
      };
      for (const opened of ["menu", "Move"] as const) {
        const menu = await coverMenu(page, LAPTOP);
        if (opened === "Move") {
          await menu.getByRole("button", { name: "Move…", exact: true }).click();
          await sheet(page, "Move").waitFor();
        }
        await setCover(dm, campaignId, pageId, null);
        await readAgain();
        await waitFor("the cover gone", async () => (await headerCover(page).count()) === 0 || null);
        assert.equal(await page.getByRole("dialog").count(), 0);
        assert.equal(await page.getByRole("group", { name: "Cover", exact: true }).count(), 0);
        if (opened === "Move") await focusOn(page, "BUTTON Page actions");
        await setCover(dm, campaignId, pageId, { image: picture.id, x: 0.5, y: 0.5, description: "" });
        await readAgain();
        await headerCover(page).waitFor();
        assert.equal(await page.getByRole("dialog").count(), 0, `the ${opened} opens no sheet by itself`);
        assert.equal(await page.getByRole("group", { name: "Cover", exact: true }).count(), 0, `nor the ${opened} its menu`);
      }
    } finally {
      await done(context);
    }
  });

  test("with the keyboard alone: Add a cover, a tile, the arrow keys and Enter save, and the focus lands on Move's marker, the header's Cover, Undo, the step's heading and Cover again (COV2-OPUS-2)", async () => {
    const { dm, campaignId, pageId } = await pageWithPicture();
    const { context, page } = await open(LAPTOP, `/c/${campaignId}/pages/${pageId}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const tabTo = async (name: string) => {
        for (let i = 0; i < 12 && (await focused(page)) !== name; i++) await page.keyboard.press("Tab");
        assert.equal(await focused(page), name);
      };
      await page.getByRole("button", { name: "Page actions" }).focus();
      await page.keyboard.press("Enter");
      await tabTo("BUTTON Add a cover…");
      await page.keyboard.press("Enter");
      await sheet(page, "Add a cover").waitFor();
      await tabTo("BUTTON The harbor at dusk");
      await page.keyboard.press("Enter");
      await focusOn(page, "BUTTON Center of the cover, 50% across, 50% down");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Shift+ArrowDown");
      await focusOn(page, "BUTTON Center of the cover, 52% across, 60% down");
      await page.keyboard.press("Tab");
      await focusOn(page, /^INPUT/);
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("Mira at the harbor");
      await page.keyboard.press("Enter");
      await focusOn(page, "BUTTON Cover");
      assert.deepEqual(await storedCover(pageId), { image: (await storedCover(pageId))!.image, x: 5_200, y: 6_000, description: "Mira at the harbor" });

      await page.keyboard.press("Enter");
      await tabTo("BUTTON Remove cover");
      await page.keyboard.press("Enter");
      await focusOn(page, "BUTTON Undo");
      await page.keyboard.press("Enter");
      await page.getByRole("status").filter({ hasText: "Cover is back." }).waitFor();
      await focusOn(page, "BUTTON Cover");

      // A picture on its way: the step's heading takes the focus, and Escape gives it back to the cover.
      await page.keyboard.press("Enter");
      await tabTo("BUTTON Change cover…");
      await page.keyboard.press("Enter");
      const change = sheet(page, "Change cover");
      await focusOn(page, "BUTTON Choose a picture");
      const write = held();
      await page.route("**/pages/*/images", async (route) => {
        await write.wait;
        await route.continue().catch(() => undefined);
      });
      await change.locator('input[type="file"]').setInputFiles({ name: "mira.png", mimeType: "image/png", buffer: await quarters(600, 800) });
      await change.getByText("Uploading…").waitFor();
      await focusOn(page, "H2 Change cover");
      await page.keyboard.press("Escape");
      await focusOn(page, "BUTTON Cover");
      write.go();
      await page.unrouteAll();
      await shots.take(page, "covers-keyboard-focus-1280", { fullPage: false });
    } finally {
      await done(context);
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    test(`a second tap where Undo comes up after Remove cover leaves the cover away, at ${size.width} px`, async () => {
      const { dm, campaignId, pageId, picture } = await pageWithPicture();
      await setCover(dm, campaignId, pageId, { image: picture.id, x: 0.5, y: 0.5, description: "" });
      const { context, page } = await open(size, `/c/${campaignId}/pages/${pageId}`, dm);
      try {
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        const remove = (await coverMenu(page, size)).getByRole("button", { name: "Remove cover" });
        const undo = page.getByRole("button", { name: "Undo", exact: true }).and(page.getByRole("status").getByRole("button"));
        await holdClock(page);
        await press(size, remove);
        await undo.waitFor();
        await press(size, undo);
        await sleep(300);
        assert.equal(await undo.isVisible(), true, "Undo still stands");
        await pastDoubleTap(page);
        await press(size, undo);
        await page.getByRole("status").filter({ hasText: "Cover is back." }).waitFor();
      } finally {
        await done(context);
      }
    });
  }

  test("Undo pressed while the read after Remove cover is out waits for that read, so once the cover is back no read takes it away again, nor the focus on it (M4C3-ASTRA-12's rule)", async () => {
    const { dm, campaignId, pageId, picture } = await pageWithPicture();
    await setCover(dm, campaignId, pageId, { image: picture.id, x: 0.5, y: 0.5, description: "" });
    const { context, page } = await open(LAPTOP, `/c/${campaignId}/pages/${pageId}`, dm);
    // The read the removal queues answers with the page as the server held it then, as a slow server's would, once the
    // test lets it go.
    const late = held();
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const menu = await coverMenu(page, LAPTOP);
      await menu.getByRole("button", { name: "Remove cover" }).focus();
      // The page's reads answered from the removal on: its own read, then the one Undo queues.
      const isRead = (url: URL) => url.pathname.endsWith(`/pages/${pageId}`);
      let reads = 0;
      page.on("response", (res) => {
        if (res.request().method() === "GET" && isRead(new URL(res.url()))) reads += 1;
      });
      let holding = false;
      await page.route(isRead, async (route) => {
        if (route.request().method() !== "GET" || holding) return route.fallback();
        holding = true;
        const response = await route.fetch();
        await late.wait;
        await route.fulfill({ response }).catch(() => undefined);
      });
      await page.keyboard.press("Enter");
      await focusOn(page, "BUTTON Undo");
      // The cover writes the page sends from here on, and each time the header's cover goes.
      await page.evaluate(() => {
        const g = globalThis as unknown as {
          __coverWrites: number;
          __coverGone: number;
          fetch: (input: unknown, init?: { method?: string }) => Promise<unknown>;
          document: { querySelector(s: string): unknown };
          MutationObserver: new (f: () => void) => { observe(n: unknown, o: object): void };
        };
        g.__coverWrites = 0;
        const send = g.fetch.bind(globalThis);
        g.fetch = (input, init) => {
          if (init?.method === "POST" && String(input).endsWith("/cover")) g.__coverWrites += 1;
          return send(input, init);
        };
        g.__coverGone = 0;
        let shown = false;
        new g.MutationObserver(() => {
          const now = g.document.querySelector("article [data-cover-frame]") !== null;
          if (shown && !now) g.__coverGone += 1;
          shown = now;
        }).observe(g.document, { childList: true, subtree: true });
      });
      await page.keyboard.press("Enter");
      // Its write goes behind the read out, which can then never answer after it with no cover.
      assert.equal(await page.evaluate(() => (globalThis as unknown as { __coverWrites: number }).__coverWrites), 0, "Undo waits for the read out");
      late.go();
      await page.getByRole("status").filter({ hasText: "Cover is back." }).waitFor();
      await waitFor("the removal's read and the one Undo queued, answered", () => reads >= 2 || null);
      await page.unrouteAll({ behavior: "wait" });
      await headerCover(page).waitFor();
      await focusOn(page, "BUTTON Cover");
      assert.equal(await page.evaluate(() => (globalThis as unknown as { __coverWrites: number }).__coverWrites), 1);
      assert.equal(await page.evaluate(() => (globalThis as unknown as { __coverGone: number }).__coverGone), 0, "the cover never went again once back");
    } finally {
      late.go();
      await done(context);
    }
  });

  test("Move's point follows the primary pointer alone: a right click and a second finger leave it, and a second finger lifted ends no drag (COV2-OPUS-11)", async () => {
    const { dm, campaignId, pageId } = await pageWithPicture();
    const { context, page } = await open(LAPTOP, `/c/${campaignId}/pages/${pageId}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      await sheet(page, "Add a cover").getByRole("button", { name: "The harbor at dusk" }).click();
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      const frame = page.locator("[data-cover-move]");
      const box = (await frame.boundingBox())!;
      await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.75, { button: "right" });
      await frames(page);
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      // The mouse drags, and a second pointer comes down and goes up partway.
      const second = (type: string, at: { x: number; y: number }) =>
        frame.evaluate(
          (el, { type, at }) => {
            const dom = globalThis as unknown as { PointerEvent: new (t: string, i: object) => unknown };
            (el as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(new dom.PointerEvent(type, { pointerId: 77, pointerType: "touch", isPrimary: false, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }));
          },
          { type, at },
        );
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
      await page.mouse.down();
      await second("pointerdown", { x: box.x + box.width * 0.9, y: box.y + box.height * 0.1 });
      await frames(page);
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      await second("pointerup", { x: box.x + box.width * 0.9, y: box.y + box.height * 0.1 });
      await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.75, { steps: 4 });
      await move.getByRole("button", { name: markerAt(25, 75) }).waitFor();
      await page.mouse.up();
    } finally {
      await done(context);
    }
  });

  test("a Map's cover smaller than a touch target is a 44 px button that holds the picture whole with its pencil clear of it, and Move gives a thin picture a frame a finger reaches (COV2-ASTRA-03, COV2-OPUS-12)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const pictures: Array<{ id: string; width: number; height: number }> = [];
    for (const [w, h] of [[20, 20], [2_000, 20]] as const) {
      const made = await newPage(dm, campaign.id, `Chart ${w} by ${h}`, "map");
      const p = await uploaded(dm, campaign.id, made.id, await quarters(w, h));
      await setCover(dm, campaign.id, made.id, { image: p.id, x: 0.5, y: 0.5, description: "" });
      pictures.push({ id: made.id, width: w, height: h });
    }
    const thin = await newPage(dm, campaign.id, "The long chart", "map");
    const { context, page } = await open(PHONE, `/c/${campaign.id}`, dm);
    try {
      for (const p of pictures) {
        await page.goto(`${server.origin}/c/${campaign.id}/pages/${p.id}`);
        const button = page.getByRole("button", { name: "Cover", exact: true });
        await button.waitFor();
        await coversLoaded(page, "article img[data-cover]");
        const outer = (await button.boundingBox())!;
        const img = (await button.locator("img").boundingBox())!;
        assert.ok(outer.width >= 43.5 && outer.height >= 43.5, `${p.width} × ${p.height}: the button is ${outer.width} × ${outer.height}`);
        assert.ok(Math.abs(img.width / img.height - p.width / p.height) / (p.width / p.height) < 0.05, `and the picture keeps its shape: ${img.width} × ${img.height}`);
        assert.ok(img.x >= outer.x - 0.5 && img.x + img.width <= outer.x + outer.width + 0.5 && img.y >= outer.y - 0.5 && img.y + img.height <= outer.y + outer.height + 0.5, "inside it");
        const pencil = (await button.locator("span:has(> svg)").boundingBox())!;
        assert.ok(pencil.x >= outer.x - 0.5 && pencil.x + pencil.width <= outer.x + outer.width + 0.5 && pencil.y >= outer.y - 0.5 && pencil.y + pencil.height <= outer.y + outer.height + 0.5, "the pencil inside it too");
        if (p.width < 44) assert.ok(pencil.x >= img.x + img.width, "beside a picture it would hide");
        await layoutOk(page, PHONE, `header-map-${p.width}x${p.height}`);
        await button.tap();
        await page.getByRole("group", { name: "Cover", exact: true }).getByRole("button", { name: "Remove cover" }).waitFor();
      }

      // Move with a picture 2,048 px wide and 1 tall, then one 1 wide and 2,048 tall.
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${thin.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      for (const [w, h] of [[2_048, 1], [1, 2_048]] as const) {
        const opened = page.getByRole("button", { name: "Cover", exact: true });
        if (await opened.count()) await (await coverMenu(page, PHONE)).getByRole("button", { name: "Change cover" }).tap();
        else await press(PHONE, await addCover(page, PHONE));
        const pick = page.getByRole("dialog").first();
        await pick.locator('input[type="file"]').setInputFiles({ name: "chart.png", mimeType: "image/png", buffer: await quarters(w, h) });
        const move = sheet(page, "Move");
        await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
        const frame = (await page.locator("[data-cover-move]").boundingBox())!;
        const marker = (await move.getByRole("button", { name: /^Center of the cover/ }).boundingBox())!;
        assert.ok(frame.width >= 43.5 && frame.height >= 43.5, `${w} × ${h}: Move's frame is ${frame.width} × ${frame.height}`);
        assert.ok(frame.height <= PHONE.height * 0.45 + 1 && frame.width <= PHONE.width, `and stays within the sheet: ${frame.width} × ${frame.height}`);
        assert.ok(marker.y >= frame.y - 0.5 && marker.y + marker.height <= frame.y + frame.height + 0.5, "the marker shows whole across the frame's short side");
        // A tap along the long side puts the point there, and the short side, drawn under 1 px, keeps its 50% though the
        // tap is well off its middle, where every press once put the point at an edge (COV2-OPUS-13, M4BT-FABLE-03).
        const at = w > h ? { x: frame.x + frame.width * 0.25, y: frame.y + frame.height * 0.2 } : { x: frame.x + frame.width * 0.2, y: frame.y + frame.height * 0.25 };
        await page.touchscreen.tap(at.x, at.y);
        await move.getByRole("button", { name: w > h ? markerAt(25, 50) : markerAt(50, 25) }).waitFor();
        // movePictureSizes() for each, as client/lib/coverView.test.ts reads it.
        assert.equal(await move.locator("[data-cover-picture] img").getAttribute("sizes"), w > h ? "(max-width: 1023px) calc(100vw - 32px), 598px" : "(max-width: 32px) calc(100vw - 32px), 1px", "Move's picture asks for the width it draws at");
        await layoutOk(page, PHONE, `move-${w}x${h}`);
        await move.getByRole("button", { name: "Save" }).tap();
        await waitFor("the sheet shut", async () => (await move.count()) === 0 || null);
      }
    } finally {
      await done(context);
    }
  });

  test("a preview with a banner stands above a link near the window's bottom, below one near its top, and cut to the window when neither side fits, never over the link (COV2-ASTRA-04)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const docks = await newPage(dm, campaign.id, "The Docks", "place");
    const quay = await uploaded(dm, campaign.id, docks.id, await quarters(1600, 400));
    await setCover(dm, campaign.id, docks.id, { image: quay.id, x: 0.3, y: 0.4, description: "" });
    const words = "Salt-stained piers run out past the breakwater, where the night ferries tie up and the harbormaster keeps her ledger of every hull that comes and goes. ";
    await savedBody(dm, campaign.id, docks.id, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words.repeat(3) }] }] });
    const log = await newPage(dm, campaign.id, "Session one", "session");
    const filler = Array.from({ length: 24 }, (_, i) => ({ type: "paragraph", content: [{ type: "text", text: `Line ${i + 1} of the night's log.` }] }));
    const handle = crypto.randomUUID();
    const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [log.id]);
    const res = await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${log.id}/body`, { baseRev: rows[0]!.body_rev, saveId: crypto.randomUUID(), doc: { type: "doc", content: [...filler, { type: "paragraph", content: [{ type: "text", text: "Then " }, { type: "pageMention", attrs: { link: handle, text: "The Docks" } }, { type: "text", text: "." }] }, ...filler] }, newLinks: { [handle]: docks.id } });
    assert.equal(res.status, 200);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${log.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const link = page.locator(".hoard-editor .hoard-mention-link").first();
      await link.waitFor();
      const card = page.getByRole("tooltip");
      /** Scrolls the link's top to `top`, shows its preview, and answers where both stand. */
      const show = async (top: number) => {
        await page.mouse.move(0, 0);
        await card.waitFor({ state: "detached" });
        const now = (await link.boundingBox())!;
        await page.evaluate((by) => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, by), now.y - top);
        await link.hover();
        await card.locator("img[data-cover]").waitFor();
        await coversLoaded(page, "[role=tooltip] img[data-cover]");
        await frames(page);
        return { card: (await card.boundingBox())!, link: (await link.boundingBox())!, height: await page.evaluate(() => (globalThis as unknown as { innerHeight: number }).innerHeight) };
      };
      const fits = (at: Awaited<ReturnType<typeof show>>, where: string) => {
        assert.ok(at.card.y >= -0.5 && at.card.y + at.card.height <= at.height + 0.5, `${where}: the card stays in the window: ${at.card.y} to ${at.card.y + at.card.height} of ${at.height}`);
        assert.ok(at.card.y + at.card.height <= at.link.y + 0.5 || at.card.y >= at.link.y + at.link.height - 0.5, `${where}: and off the link`);
      };
      const nearBottom = await show(800 - 230);
      fits(nearBottom, "near the bottom");
      assert.ok(nearBottom.card.y + nearBottom.card.height <= nearBottom.link.y + 0.5, "above the link");
      await shots.take(page, "covers-preview-above-1280", { fullPage: false });
      const nearTop = await show(120);
      fits(nearTop, "near the top");
      assert.ok(nearTop.card.y >= nearTop.link.y + nearTop.link.height - 0.5, "below the link");
      await page.setViewportSize({ width: 1280, height: 400 });
      const cramped = await show(180);
      fits(cramped, "in a short window");
      await shots.take(page, "covers-preview-cut-1280x400", { fullPage: false });
    } finally {
      await done(context);
    }
  });

  test("a cover that cannot load shows the type's mark and says so in the header, keeps its slot in a list, and leaves a mention and a preview as words (COV2-FABLE-7)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "Mira Vell", "person");
    const docks = await newPage(dm, campaign.id, "The Docks", "place");
    const portrait = await uploaded(dm, campaign.id, mira.id, await quarters(600, 800));
    const banner = await uploaded(dm, campaign.id, docks.id, await quarters(1600, 400));
    await setCover(dm, campaign.id, mira.id, { image: portrait.id, x: 0.5, y: 0.5, description: "Mira at the harbor" });
    await setCover(dm, campaign.id, docks.id, { image: banner.id, x: 0.5, y: 0.5, description: "" });
    const log = await newPage(dm, campaign.id, "Session one", "session");
    await mentions(dm, campaign.id, log.id, [{ id: mira.id, title: "Mira Vell" }, { id: docks.id, title: "The Docks" }]);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}`, dm);
    try {
      for (const id of [portrait.id, banner.id]) await page.route(`**/images/${id}/**`, (route) => route.fulfill({ status: 404, body: "" }));
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${mira.id}`);
      const frame = headerCover(page);
      await frame.locator("[data-cover-lost]").waitFor();
      await page.getByText("This image isn't available.").waitFor();
      assert.equal(await frame.locator("img").count(), 0);
      await page.getByRole("button", { name: "Cover", exact: true }).waitFor();
      await shots.take(page, "covers-lost-header-1280", { fullPage: false });

      await page.goto(`${server.origin}/c/${campaign.id}/people`);
      const row = page.locator("main li").filter({ hasText: "Mira Vell" });
      await row.locator("[data-cover-slot]").waitFor();
      assert.equal(await row.locator("img[data-cover]").count(), 0, "the row keeps its slot with the type's mark");

      await page.goto(`${server.origin}/c/${campaign.id}/pages/${log.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const mentioned = page.locator(".hoard-editor .hoard-mention-link");
      await mentioned.nth(1).waitFor();
      await waitFor("the mentions as words", async () => (await page.locator(".hoard-editor .hoard-mention-cover").count()) === 0 || null);
      for (const [i, title] of [[0, "Mira Vell"], [1, "The Docks"]] as const) {
        await mentioned.nth(i).hover();
        const card = page.getByRole("tooltip");
        await card.getByText(title).first().waitFor();
        await waitFor(`${title}'s preview without its picture`, async () => (await card.locator("img").count()) === 0 || null);
        await page.mouse.move(0, 0);
        await card.waitFor({ state: "detached" });
      }
    } finally {
      await done(context);
    }
  });
});

describe("flows end to end", () => {
  test("a DM gives Mira Vell a portrait from a file and moves it, shares her with Bree, who sees it in the header, the People list and a mention until she is hidden again, makes a body image a Place's banner, previews it as Bree and as a Viewer, changes it to a Map and duplicates it, and Bree gives her own Character a portrait", async () => {
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const vale = await signedUpAccount(server, { displayName: "Vale" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, bree.email, "player");
    await addMember(campaign.id, vale.email, "viewer");
    const mira = await newPage(dm, campaign.id, "Mira Vell", "person");
    const log = await newPage(dm, campaign.id, "Session one", "session");
    await mentions(dm, campaign.id, log.id, [{ id: mira.id, title: "Mira Vell" }]);
    await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${log.id}/audience`, { audience: "party" });
    const docks = await newPage(dm, campaign.id, "The Docks", "place");
    const quay = await uploaded(dm, campaign.id, docks.id, await quarters(1200, 600));
    await savedBody(dm, campaign.id, docks.id, { type: "doc", content: [{ type: "image", attrs: { asset: quay.id, alt: "The quay at noon" } }] });
    await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${docks.id}/audience`, { audience: "party" });

    const ash = await open(LAPTOP, `/c/${campaign.id}/pages/${mira.id}`, dm);
    const breeTab = await open(PHONE, `/c/${campaign.id}`, bree);
    try {
      const page = ash.page;
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      await sheet(page, "Add a cover").locator('input[type="file"]').setInputFiles({ name: "mira.png", mimeType: "image/png", buffer: await quarters(800, 1000) });
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      await move.getByRole("button", { name: /^Center of the cover/ }).focus();
      await page.keyboard.press("Shift+ArrowUp");
      await move.getByLabel("Describe this image for someone who can't see it").fill("Mira Vell, harbormaster");
      await move.getByRole("button", { name: "Save" }).click();
      await headerCover(page).waitFor();
      const portrait = (await storedCover(mira.id))!;
      assert.deepEqual({ x: portrait.x, y: portrait.y, description: portrait.description }, { x: 5_000, y: 4_000, description: "Mira Vell, harbormaster" });

      // Shared with Bree: the header, the People list and Session one's mention carry the portrait.
      await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/audience`, { audience: "chosen", readers: [await accountId(bree)] });
      const b = breeTab.page;
      await b.goto(`${server.origin}/c/${campaign.id}/pages/${mira.id}`);
      await headerCover(b).waitFor();
      assert.equal(await headerCover(b).locator("img").getAttribute("alt"), "Mira Vell, harbormaster");
      assert.equal(await b.getByRole("button", { name: "Cover", exact: true }).count(), 0, "a reader sees the picture alone");
      await coversLoaded(b, "article img[data-cover]");
      await shots.take(b, "covers-flow-bree-header-390");
      const small = `/api/campaigns/${campaign.id}/images/${portrait.image}/small`;
      await b.goto(`${server.origin}/c/${campaign.id}/people`);
      await b.locator(`main img[data-cover="${portrait.image}"]`).waitFor();
      await shots.take(b, "covers-flow-bree-people-390");
      await b.goto(`${server.origin}/c/${campaign.id}/pages/${log.id}`);
      await b.locator(`.hoard-editor .hoard-mention-cover[data-cover="${portrait.image}"]`).waitFor();
      await shots.take(b, "covers-flow-bree-mention-390");

      // Hidden again: her list and the mention lose it, and its file answers 404.
      await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/audience`, { audience: "dms" });
      await b.reload();
      await b.locator(".hoard-editor .hoard-mention").first().waitFor();
      assert.equal(await b.locator(".hoard-mention-cover").count(), 0, "the mention reads as words");
      await b.goto(`${server.origin}/c/${campaign.id}/people`);
      // The list's empty words, once it has answered, so a slow list cannot pass for an empty one.
      await b.getByText(/^Nothing in this section is shared with you yet\./).waitFor();
      assert.equal(await b.locator(`img[data-cover="${portrait.image}"]`).count(), 0);
      assert.equal((await fetch(`${server.origin}${small}`, { headers: { cookie: `hoard=${bree.cookie}` } })).status, 404);

      // The Docks: its body's picture becomes its banner.
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${docks.id}`);
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      await sheet(page, "Add a cover").getByRole("button", { name: "The quay at noon" }).click();
      const bannerMove = sheet(page, "Move");
      assert.equal(await bannerMove.getByLabel("Describe this image for someone who can't see it").inputValue(), "The quay at noon", "a body's picture starts at its description");
      await bannerMove.getByRole("button", { name: "Save" }).click();
      await waitFor("the banner", async () => (await storedCover(docks.id))?.image === quay.id || null);
      assert.equal(await headerCover(page).getAttribute("data-cover-frame"), "across");

      // Previews as Bree and as a Viewer show the banner with the viewer in its address.
      for (const who of ["Preview as Bree", "Preview as a Viewer, what the party sees"]) {
        await page.getByRole("button", { name: "Page actions" }).click();
        await page.getByRole("button", { name: "Preview as", exact: true }).click();
        await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: who, exact: true }).click();
        await waitFor(`${who}'s banner`, async () => /[?&]preview=/.test((await headerCover(page).locator("img").getAttribute("src").catch(() => null)) ?? "") || null);
        assert.equal(await page.getByRole("button", { name: "Cover", exact: true }).count(), 0);
        await page.goto(`${server.origin}/c/${campaign.id}/pages/${docks.id}`);
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      }

      // A Map shows the picture whole, and its copy keeps the cover.
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByLabel("Change type", { exact: true }).selectOption("map");
      await page.getByRole("button", { name: "Change type" }).click();
      await waitFor("a Map", async () => ((await headerCover(page).getAttribute("data-cover-frame")) === "whole") || null);
      assert.equal(await headerCover(page).locator("img").evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { objectFit: string } }).getComputedStyle(el).objectFit), "contain");
      await coversLoaded(page, "article img[data-cover]");
      await shots.take(page, "covers-flow-map-1280", { fullPage: false });
      assert.equal((await storedCover(docks.id))?.image, quay.id, "a change of type keeps the cover");
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByRole("group", { name: "Page actions" }).getByRole("button", { name: "Duplicate", exact: true }).click();
      await waitFor("the copy", () => !page.url().endsWith(docks.id) || null);
      const copyId = /\/pages\/([0-9a-f-]{36})$/.exec(new URL(page.url()).pathname)![1]!;
      await headerCover(page).waitFor();
      assert.deepEqual(await storedCover(copyId), await storedCover(docks.id), "the copy has its source's cover");

      // Bree gives her own Character a portrait.
      const hers = await newPage(bree, campaign.id, "Wren Hollow", "character");
      await b.goto(`${server.origin}/c/${campaign.id}/pages/${hers.id}`);
      await b.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await press(PHONE, await addCover(b, PHONE));
      await sheet(b, "Add a cover").locator('input[type="file"]').setInputFiles({ name: "wren.png", mimeType: "image/png", buffer: await quarters(600, 600) });
      const hersMove = sheet(b, "Move");
      await hersMove.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      await press(PHONE, hersMove.getByRole("button", { name: "Save" }));
      await headerCover(b).waitFor();
      const herCover = await storedCover(hers.id);
      assert.ok(herCover !== null);
      const { rows } = await db.query<{ owner_id: string | null }>("select owner_id from assets where id = $1", [herCover.image]);
      assert.equal(rows[0]?.owner_id, await accountId(bree), "her portrait is of her own budget");
      await coversLoaded(b, "article img[data-cover]");
      await shots.take(b, "covers-flow-bree-character-390");
    } finally {
      await done(breeTab.context);
      await done(ash.context);
    }
  });
});

/** A paste as the browser delivers one onto `target`, answering whether anything took it as its own (its default prevented). */
async function pasteOn(target: Locator, data: { html?: string; text?: string }): Promise<boolean> {
  return target.evaluate((el, d) => {
    const dom = globalThis as unknown as { DataTransfer: new () => { setData(t: string, v: string): void }; ClipboardEvent: new (t: string, i: object) => { defaultPrevented: boolean } };
    const dt = new dom.DataTransfer();
    if (d.html !== undefined) dt.setData("text/html", d.html);
    if (d.text !== undefined) dt.setData("text/plain", d.text);
    const event = new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    (el as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(event);
    return event.defaultPrevented;
  }, data);
}

describe("a cover from its address", () => {
  test("a DM types a picture's address in Add a cover, which the server fetches with Fetching the image… and Cancel, then moves it and saves it as the cover, and words refuse an address before it is sent", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "The Docks", "place");
    const docks = stub.picture("pictures.example.com", "/docks-typed.png", await quarters(1200, 400));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    const outside: string[] = [];
    page.on("request", (req) => {
      if (!req.url().startsWith(server.origin) && !req.url().startsWith("data:") && !req.url().startsWith("blob:")) outside.push(req.url());
    });
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      const add = sheet(page, "Add a cover");
      const field = add.getByLabel("Paste a picture's address");
      assert.equal(await field.getAttribute("placeholder"), "https://…");
      await field.fill("pictures.example.com/docks.png");
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await add.getByText("Paste a whole address that starts with https://").waitFor();
      await layoutOk(page, LAPTOP, "address-refused");

      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/images/fetch", async (route) => {
        await held;
        await route.continue().catch(() => undefined);
      });
      await field.fill(docks);
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await add.getByText("Fetching the image…").waitFor();
      await add.getByRole("button", { name: "Cancel" }).waitFor();
      assert.equal(await add.locator("img").count(), 0, "the device never loads the address");
      await layoutOk(page, LAPTOP, "fetching");
      release();
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      await page.unrouteAll();
      await move.getByLabel("Describe this image for someone who can't see it").fill("The docks at low tide");
      await move.getByRole("button", { name: "Save" }).click();
      await waitFor("the fetched cover", async () => ((await storedCover(made.id))?.description === "The docks at low tide" ? true : null));
      await headerCover(page).waitFor();
      assert.equal(stub.requests.filter((r) => r.path === "/docks-typed.png").length, 1);
      assert.deepEqual(outside, [], "no request left the page but to the app");
    } finally {
      await done(context);
    }
  });

  test("a fetch the server answers busy is asked again after its Retry-After, as the editor asks it, and the picture opens in Move (D-261218-13)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "The Harbor", "place");
    const harbor = stub.picture("pictures.example.com", "/harbor-busy.png", await quarters(1200, 400));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      const add = sheet(page, "Add a cover");
      // The first fetch meets a busy server, as when an earlier fetch still holds the account's one slot.
      const asked: number[] = [];
      await page.route("**/images/fetch", async (route) => {
        asked.push(Date.now());
        if (asked.length === 1) return route.fulfill({ status: 503, contentType: "application/json", headers: { "Retry-After": "1" }, body: '{"error":"busy"}' });
        await route.continue();
      });
      await add.getByLabel("Paste a picture's address").fill(harbor);
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await add.getByText("Fetching the image…").waitFor();
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      await page.unrouteAll();
      assert.equal(asked.length, 2, "asked twice");
      assert.ok(asked[1]! - asked[0]! >= 950, `a second apart, as its Retry-After says: ${asked[1]! - asked[0]!} ms`);
      assert.equal(stub.requests.filter((r) => r.path === "/harbor-busy.png").length, 1, "the server fetched it once");
      await move.getByRole("button", { name: "Cancel" }).click();
    } finally {
      await done(context);
    }
  });

  test("an outside picture pasted into the sheet is fetched and moved, a picture pasted into the address field is the sheet's paste and plain text goes into it as an address (D-261212-1), and a refused fetch says so in the sheet", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Mira Vell", "person");
    const portrait = stub.picture("pictures.example.com", "/mira-pasted.png", await quarters(600, 800));
    const other = stub.picture("pictures.example.com", "/mira-field.png", await quarters(500, 700));
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await press(PHONE, await addCover(page, PHONE));
      const add = sheet(page, "Add a cover");
      await add.getByRole("button", { name: "Choose a picture" }).waitFor();
      // A picture from another site pasted anywhere in the sheet.
      assert.equal(await pasteOn(add, { html: `<p>Mira</p><img src="${portrait}" alt="Mira at the helm">`, text: "Mira" }), true);
      const move = sheet(page, "Move");
      await move.getByRole("button", { name: markerAt(50, 50) }).waitFor();
      assert.equal(await move.getByLabel("Describe this image for someone who can't see it").inputValue(), "Mira at the helm");
      await press(PHONE, move.getByRole("button", { name: "Cancel" }));
      await waitFor("the sheet shut", async () => (await move.count()) === 0 || null);

      // On a phone the address field is where a paste lands: a picture there is the sheet's, plain text is the field's.
      await press(PHONE, await addCover(page, PHONE));
      const again = sheet(page, "Add a cover");
      const field = again.getByLabel("Paste a picture's address");
      await press(PHONE, field);
      assert.equal(await pasteOn(field, { text: other }), false, "plain text goes into the field as typed");
      await sleep(300);
      assert.equal(await sheet(page, "Move").count(), 0, "nothing was fetched for it");
      await field.fill(other);
      assert.equal(await pasteOn(field, { html: `<img src="${portrait}" alt="Mira again">`, text: portrait }), true, "a picture pasted into the field is the sheet's paste");
      await sheet(page, "Move").getByRole("button", { name: markerAt(50, 50) }).waitFor();
      assert.equal(await sheet(page, "Move").getByLabel("Describe this image for someone who can't see it").inputValue(), "Mira again");
      await layoutOk(page, PHONE, "pasted-field-move");
      await press(PHONE, sheet(page, "Move").getByRole("button", { name: "Save" }));
      await waitFor("the pasted cover", async () => ((await storedCover(made.id))?.description === "Mira again" ? true : null));

      // A fetch the server refuses says so in the sheet and leaves it at its choice.
      await press(PHONE, await coverMenu(page, PHONE).then((menu) => menu.getByRole("button", { name: "Change cover" })));
      const change = sheet(page, "Change cover");
      await change.getByLabel("Paste a picture's address").fill("https://pictures.example.com/missing.png");
      await press(PHONE, change.getByRole("button", { name: "Add", exact: true }));
      await change.getByText("That address didn't give an image the server could fetch. Download the image and upload it instead.").waitFor();
      await change.getByRole("button", { name: "Choose a picture" }).waitFor();
      await layoutOk(page, PHONE, "fetch-refused");
    } finally {
      await done(context);
    }
  });
});

describe("a cover with adding images by address turned off", () => {
  before(async () => {
    await server.stop();
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { ...egressEnv(), IMAGE_FETCH: "0" } });
    // The sign-ups before this one have spent the address's limit late in the suite.
    await clearLoopbackLimits();
  });

  test("the sheet shows no address field, and an outside picture pasted into it is dropped with words and never fetched", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "The Docks", "place");
    const docks = stub.picture("pictures.example.com", "/docks-off.png", await quarters(1200, 400));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await (await addCover(page, LAPTOP)).click();
      const add = sheet(page, "Add a cover");
      await add.getByRole("button", { name: "Choose a picture" }).waitFor();
      assert.equal(await add.getByLabel("Paste a picture's address").count(), 0);
      const asked = stub.lookups.length;
      assert.equal(await pasteOn(add, { html: `<img src="${docks}" alt="Docks">` }), true);
      await add.getByText("Some pasted images couldn't be added. Upload them instead.").waitFor();
      await sleep(300);
      assert.equal(stub.lookups.length, asked, "nothing looked up");
      await layoutOk(page, LAPTOP, "off-sheet");
    } finally {
      await done(context);
    }
  });
});

describe("browser protections", () => {
  test("no policy violation or Trusted Types error through every cover screen, and every blob: address revoked", () => {
    assert.deepEqual(seenViolations, []);
    for (const watch of consoles) assert.deepEqual(watch.errors.filter((e) => /trusted|TrustedHTML|TrustedScript|Content Security Policy/i.test(e)), []);
    assert.deepEqual(unrevoked, []);
  });
});
