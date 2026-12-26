import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Request } from "playwright-core";
import sharp from "sharp";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { startEgressStub, type EgressStub } from "../server/fixtures/egressStub.ts";
import { animatedWebp, flat, ftypFile, noise } from "../server/images/testing.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Images in the editor in the browser (docs/design/m4b-images.md, sections
 * 5.6 to 5.8 and 8, and section 12's Paste and drop, Device copies and
 * offline, Browser protections, Flows end to end and Narrow screens rows
 * as far as commit 3 reaches): **Image** in the bar and `/`, **Add an
 * image** with **Choose a picture**, the adding state with **Cancel**,
 * the description, the image's bar, files pasted and dropped, Hoard's own
 * copies within a budget and across budgets and campaigns, `data:`
 * pictures, AVIF, offline, held saves and waiting copies, and the flows
 * of a DM and a Player, and an image added from its address, typed in
 * **Add an image** or pasted from another site, which the server fetches
 * through a stand-in for the egress proxy and the internet
 * (server/fixtures/egressStub.ts), with fetch by address on and off.
 * Every picture is made by script.
 *
 * Every page records each `securitypolicyviolation`, each Trusted Types
 * error and each `blob:` address made and revoked, and the last test fails
 * on any violation, error or address left unrevoked.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = { width: number; height: number; phone: boolean };
const PHONE = WIDTHS[2];
const LAPTOP: Size = { width: 1280, height: 800, phone: false };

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
  for (const host of ["pictures.example.com", "photos.example.net", "wrong.example.org"]) stub.dns.set(host, ["93.184.215.14"]);
  stub.dns.set("inward.example.com", ["10.0.0.1"]);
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
  window.__uploads = [];
  const send = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (init && init.method === "POST" && init.body instanceof Blob && new URL(String(input), location.href).pathname.endsWith("/images")) {
      const entry = { size: init.body.size, head: [] };
      window.__uploads.push(entry);
      init.body.slice(0, 16).arrayBuffer().then((b) => { entry.head = [...new Uint8Array(b)]; });
    }
    return send(input, init);
  };
`;

type Win = { __violations: string[]; __blobs: Set<string>; __uploads: Array<{ size: number; head: number[] }> };

/** The first bytes and size of each picture the page has uploaded, read as the page sent it. */
async function sentPictures(page: Page): Promise<Array<{ size: number; head: Buffer }>> {
  await sleep(50);
  const list = await page.evaluate(() => (globalThis as unknown as Win).__uploads);
  return list.map((u) => ({ size: u.size, head: Buffer.from(u.head) }));
}

async function done(context: BrowserContext): Promise<void> {
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    // A page that went as it was read records nothing more, and a page whose record is missing is a broken record.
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

async function newPage(account: TestAccount, campaignId: string, title: string, type = "place"): Promise<PageAnswer> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ type, title }),
  });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

/** An upload through the route as `account`, for an image a test needs before the editor opens. */
async function uploaded(account: TestAccount, campaignId: string, pageId: string, bytes: Buffer, type = "image/png"): Promise<{ id: string; width: number; height: number }> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages/${pageId}/images`, {
    method: "POST",
    headers: { "content-type": type, origin: server.origin, "sec-fetch-site": "same-origin", cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: new Uint8Array(bytes),
  });
  if (res.status !== 200) throw new Error(`an upload answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { image: { id: string; width: number; height: number } }).image;
}

/** A body save through the route, from the page's stored revision. */
async function savedBody(account: TestAccount, campaignId: string, pageId: string, doc: unknown): Promise<void> {
  const { rev } = await stored(pageId);
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages/${pageId}/body`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ baseRev: rev, saveId: crypto.randomUUID(), doc, newLinks: {} }),
  });
  if (res.status !== 200) throw new Error(`a save answered ${res.status}: ${await res.text()}`);
}

async function stored(pageId: string): Promise<{ body: unknown; rev: number }> {
  const { rows } = await db.query<{ body: unknown; body_rev: number }>("select body, body_rev from pages where id = $1", [pageId]);
  assert.ok(rows[0]);
  return { body: rows[0].body, rev: rows[0].body_rev };
}

/** The image nodes of a page's stored body, in order. */
async function storedImages(pageId: string): Promise<Array<{ asset: string; alt: string }>> {
  const out: Array<{ asset: string; alt: string }> = [];
  const walk = (node: unknown): void => {
    const n = node as { type?: string; attrs?: { asset: string; alt: string }; content?: unknown[] };
    if (n.type === "image" && n.attrs) out.push({ asset: n.attrs.asset, alt: n.attrs.alt });
    for (const child of n.content ?? []) walk(child);
  };
  walk((await stored(pageId)).body);
  return out;
}

/** The images the page's body uses, as the save's sync writes them, without its cover's use (docs/design/m4b-covers.md, section 5.5). */
async function uses(pageId: string): Promise<string[]> {
  const { rows } = await db.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1 and part = 'body' order by asset_id", [pageId]);
  return rows.map((r) => r.asset_id);
}

function editorOf(page: Page) {
  return page.getByRole("textbox", { name: "Page text" });
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

async function saved(page: Page): Promise<void> {
  await sleep(50);
  await waitFor("Saved", async () => (await status(page)).startsWith("Saved"), 15_000);
}

/** The page open for editing: its bar shows once the editor takes the page's lock. */
async function editing(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

/** A picture made by script: a flat color, or noise, which compresses poorly. */
async function picture(width: number, height: number, format: "png" | "jpeg" | "webp" | "gif" | "avif" = "png", opts: { noisy?: boolean; alpha?: boolean } = {}): Promise<Buffer> {
  const base = opts.noisy ? noise(width, height, opts.alpha ? 4 : 3) : flat(width, height, opts.alpha ? { channels: 4, color: { r: 200, g: 120, b: 40, alpha: 0.5 } } : { color: { r: 40, g: 120, b: 200 } });
  return base.toFormat(format).toBuffer();
}

/** Chooses a file in Add an image, opened from the bar. */
async function choose(page: Page, file: { name: string; mimeType: string; buffer: Buffer }): Promise<void> {
  await page.getByRole("button", { name: "Image", exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles(file);
}

type Dom = {
  DataTransfer: new () => { setData(type: string, data: string): void; items: { add(file: unknown): void } };
  File: new (parts: unknown[], name: string, opts: { type: string }) => unknown;
  ClipboardEvent: new (type: string, init: object) => unknown;
  DragEvent: new (type: string, init: object) => unknown;
  Uint8Array: Uint8ArrayConstructor;
};
type El = { dispatchEvent(e: unknown): boolean };
type Clip = { html?: string; text?: string; files?: Array<{ name: string; type: string; bytes: number[] }> };

/** A paste as the browser delivers one, with the clipboard's HTML, text and files. */
async function paste(page: Page, data: Clip): Promise<void> {
  await editorOf(page).evaluate((el, d) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer();
    if (d.html !== undefined) dt.setData("text/html", d.html);
    if (d.text !== undefined) dt.setData("text/plain", d.text);
    for (const f of d.files ?? []) dt.items.add(new dom.File([new dom.Uint8Array(f.bytes)], f.name, { type: f.type }));
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
}

/** A drop of files or HTML from outside the page onto the editor, at a point of its text. */
async function drop(page: Page, data: Clip, at: { x: number; y: number }): Promise<void> {
  await editorOf(page).evaluate(
    (el, d) => {
      const dom = globalThis as unknown as Dom;
      const dt = new dom.DataTransfer();
      if (d.html !== undefined) dt.setData("text/html", d.html);
      if (d.text !== undefined) dt.setData("text/plain", d.text);
      for (const f of d.files ?? []) dt.items.add(new dom.File([new dom.Uint8Array(f.bytes)], f.name, { type: f.type }));
      (el as unknown as El).dispatchEvent(new dom.DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true, clientX: d.x, clientY: d.y }));
    },
    { ...data, ...at },
  );
}

/** A copy as the browser delivers one, with what the editor put on the clipboard. */
async function copied(page: Page): Promise<{ html: string; text: string }> {
  return editorOf(page).evaluate((el) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer() as unknown as { getData(type: string): string };
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }));
    return { html: dt.getData("text/html"), text: dt.getData("text/plain") };
  });
}

function fileOf(name: string, type: string, bytes: Buffer): { name: string; type: string; bytes: number[] } {
  return { name, type, bytes: [...bytes] };
}

/** Each upload request the page sends, with when it started and ended, to tell whether two were out at once. */
function uploadsOf(page: Page): { list: Array<{ start: number; end: number | null }>; overlapped(): boolean } {
  const list: Array<{ start: number; end: number | null; req: Request }> = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/images$/.test(new URL(req.url()).pathname)) list.push({ start: Date.now(), end: null, req });
  });
  const ended = (req: Request) => {
    const found = list.find((u) => u.req === req);
    if (found) found.end = Date.now();
  };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  return {
    list,
    overlapped: () => list.some((a, i) => list.some((b, j) => i < j && b.start < (a.end ?? Infinity) && a.start < (b.end ?? Infinity))),
  };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m4b3-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

async function api(account: TestAccount, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${server.origin}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function accountId(account: TestAccount): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
  return rows[0]!.id;
}

/** Each image's campaign and budget, `null` for the DMs'. */
async function owners(ids: readonly string[]): Promise<Array<{ campaign: string; owner: string | null }>> {
  const { rows } = await db.query<{ campaign_id: string; owner_id: string | null }>("select campaign_id, owner_id from assets where id = any($1::uuid[]) order by id", [ids]);
  return rows.map((r) => ({ campaign: r.campaign_id, owner: r.owner_id }));
}

/** Images uploaded and never placed, swept as two days past would sweep them. */
async function swept(campaignId: string, ids: readonly string[]): Promise<void> {
  await db.query("update assets set unused_since = now() - interval '49 hours' where id = any($1::uuid[])", [ids]);
  const { rows } = await db.query<{ image_id: string }>("select image_id from hoard_sweep_images($1)", [campaignId]);
  assert.deepEqual(rows.map((r) => r.image_id).sort(), [...ids].sort());
}

/** Hoard's own copy of an image, as the editor puts it on the clipboard. */
function hoardCopy(id: string, campaignId: string, budget: string, alt: string): string {
  return `<img data-hoard-image="${id}" data-hoard-campaign="${campaignId}" data-hoard-owner="${budget}" alt="${alt}">`;
}

/** Whether every picture the editor or body shows has loaded, `count` of them. */
async function loaded(page: Page, count: number): Promise<void> {
  await waitFor(`${count} pictures loaded`, async () => {
    const shown = await page.locator(".hoard-image-picture").evaluateAll((els) => els.map((el) => (el as unknown as { complete: boolean; naturalWidth: number }).complete && (el as unknown as { naturalWidth: number }).naturalWidth > 0));
    return (shown.length === count && shown.every(Boolean)) || null;
  });
}

/** The body saves the page sends, as sent. */
function savesOf(page: Page): string[] {
  const saves: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/body$/.test(new URL(req.url()).pathname)) saves.push(req.postData() ?? "");
  });
  return saves;
}

/**
 * Everything the app keeps on the device that a script can read: Web
 * Storage, every IndexedDB store, a Blob or bytes named by their size, and
 * Cache Storage's addresses.
 */
const DEVICE_STORAGE = `(async () => {
  const out = [];
  for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) out.push(store.key(i) + "=" + store.getItem(store.key(i)));
  const named = (_k, v) => (v instanceof Blob ? "[Blob " + v.size + "]" : v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? "[Bytes " + v.byteLength + "]" : v);
  for (const info of await indexedDB.databases()) {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open(info.name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    for (const name of db.objectStoreNames) {
      const all = await new Promise((resolve, reject) => { const r = db.transaction(name).objectStore(name).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      out.push(info.name + "/" + name + "=" + JSON.stringify(all, named));
    }
    db.close();
  }
  for (const key of await caches.keys()) for (const req of await (await caches.open(key)).keys()) out.push("cache " + key + " " + req.url);
  return out.join("\\n");
})()`;

/** The page copies this device keeps, as stored. */
async function drafts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "");
    return keys.filter((k) => k.startsWith("hoard.draft.")).map((k) => storage.getItem(k) ?? "");
  });
}

/** What the device holds, checked to hold nothing of an image's bytes, address or adding state. */
async function deviceHoldsNoPicture(page: Page): Promise<string> {
  const held = (await page.evaluate(DEVICE_STORAGE)) as string;
  for (const mark of ["[Blob", "[Bytes", "data:image", "blob:", "paste:", "Uploading", "hoard-image-adding", "iVBORw0KGgo", "/9j/", "UklGR"]) assert.ok(!held.includes(mark), `the device holds ${mark}`);
  assert.doesNotMatch(held, /[A-Za-z0-9+/]{400,}/, "no long run of base64");
  return held;
}

const DESCRIBE = "Describe this image for someone who can't see it";
const IMAGE_HELD = "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them.";

/** The held line's **Remove image**, not an image's own. */
function heldRemove(page: Page): Locator {
  return page.getByRole("status").filter({ hasText: IMAGE_HELD }).getByRole("button", { name: "Remove image" });
}

describe("adding an image", () => {
  test("a DM adds a picture from the bar's Choose a picture, sees it uploading with Cancel, describes it, and it saves with its ID and description, then Remove image takes it out", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("The harbor at dusk.");
      // The upload is held until the test lets it go, so the adding state can be seen.
      let release!: () => void;
      let held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/pages/*/images", async (route) => {
        await held;
        await route.continue();
      });
      await choose(page, { name: "harbor.png", mimeType: "image/png", buffer: await picture(640, 480) });
      const adding = editorOf(page).locator(".hoard-image-adding");
      await adding.waitFor();
      assert.equal((await adding.getByRole("status").textContent())?.trim(), "Uploading…");
      await adding.getByRole("button", { name: "Cancel" }).waitFor();
      await shots.take(page, "m4b3-adding-1280");
      release();
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      assert.equal(await adding.count(), 0, "the adding state goes once the image is placed");
      // The description is asked at once, under the image, and takes the focus (D-261211-22, M4B3-FABLE-20).
      const field = page.getByLabel("Describe this image for someone who can't see it");
      await field.waitFor();
      await waitFor("the description focused", () => field.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el) || null);
      assert.equal(await field.getAttribute("placeholder"), "A rusted key on a velvet cushion");
      await field.fill("The harbor of Saltmere at dusk");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await saved(page);
      const images = await storedImages(made.id);
      assert.equal(images.length, 1);
      assert.equal(images[0]!.alt, "The harbor of Saltmere at dusk");
      assert.deepEqual(await uses(made.id), [images[0]!.asset]);
      assert.equal(await editorOf(page).locator(".hoard-image-picture").getAttribute("alt"), "The harbor of Saltmere at dusk");
      // A tap selects it and shows its bar.
      await editorOf(page).locator(".hoard-image-picture").click();
      const description = page.getByRole("button", { name: "Description" });
      await description.waitFor();
      // Backing out of the field gives the focus back to what opened it.
      for (const backOut of [() => page.getByRole("button", { name: "Cancel", exact: true }).click(), () => page.keyboard.press("Escape")]) {
        await description.click();
        await waitFor("the description focused", () => field.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el) || null);
        await backOut();
        await waitFor("the focus back on Description", () => description.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el) || null);
      }
      await page.getByRole("button", { name: "Remove image" }).click();
      await saved(page);
      assert.deepEqual(await storedImages(made.id), []);
      assert.deepEqual(await uses(made.id), []);
      // A writer who types while a picked picture uploads has moved on: it lands with its field open, without the focus,
      // and the typing goes on in the text (D-261211-22, M4B3-FABLE-20).
      held = new Promise<void>((resolve) => (release = resolve));
      await choose(page, { name: "quay.png", mimeType: "image/png", buffer: await picture(320, 240) });
      await adding.waitFor();
      await waitFor("the text focused", () => editorOf(page).evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el) || null);
      await page.keyboard.type(" Still typing.");
      release();
      await field.waitFor();
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      assert.equal(await field.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el), false, "the field does not take the focus");
      assert.equal(await editorOf(page).evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el), true, "the text keeps it");
      await page.keyboard.type(" More.");
      await editorOf(page).getByText("Still typing. More.", { exact: false }).waitFor();
    } finally {
      await done(context);
    }
  });
});

const FETCH_FAILED = "That address didn't give an image the server could fetch. Download the image and upload it instead.";

/** Requests the page makes anywhere but the app's own origin, `data:` and `blob:`, which should be none. */
function outsideRequests(page: Page): string[] {
  const outside: string[] = [];
  page.on("request", (req) => {
    if (!req.url().startsWith(server.origin) && !req.url().startsWith("data:") && !req.url().startsWith("blob:")) outside.push(req.url());
  });
  return outside;
}

/** Whether a label draws on one line, as ux-pass.md asks of every label. */
async function oneLine(label: Locator): Promise<boolean> {
  return label.evaluate((el) => {
    const w = globalThis as unknown as { getComputedStyle(e: unknown): { lineHeight: string; fontSize: string } };
    const style = w.getComputedStyle(el);
    const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5;
    return (el as unknown as { getBoundingClientRect(): { height: number } }).getBoundingClientRect().height < line * 1.5;
  });
}

describe("adding an image from its address", () => {
  test("a DM types an address in Add an image: words refuse one before it is sent, the adding state says Fetching the image… with Cancel and no picture, and the picture lands asking for its description with the focus, fetched by the server alone", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const harbor = stub.picture("pictures.example.com", "/harbor-typed.png", await picture(640, 480, "png", { noisy: true }));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    const outside = outsideRequests(page);
    const fetches: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname.endsWith("/images/fetch")) fetches.push(req.postData() ?? "");
    });
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("The harbor at dusk.");
      await page.getByRole("button", { name: "Image", exact: true }).click();
      const add = page.getByRole("group", { name: "Add an image" });
      const field = add.getByLabel("Paste a picture's address");
      assert.equal(await field.getAttribute("placeholder"), "https://…");
      assert.ok(await oneLine(add.getByText("Paste a picture's address", { exact: true })));
      for (const [typed, words] of [
        ["pictures.example.com/harbor.png", "Paste a whole address that starts with https://"],
        ["http://pictures.example.com/harbor.png", "Paste a whole address that starts with https://"],
        [`https://pictures.example.com/${"a".repeat(2_100)}.png`, "That address is too long."],
      ] as const) {
        await field.fill(typed);
        await add.getByRole("button", { name: "Add", exact: true }).click();
        await add.getByText(words).waitFor();
      }
      await shots.take(page, "m4b4-address-refused-1280");
      assert.deepEqual(fetches, [], "nothing sent before the address is whole");

      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/images/fetch", async (route) => {
        await held;
        await route.continue().catch(() => undefined);
      });
      await field.fill(` ${harbor} `);
      await field.press("Enter");
      const adding = editorOf(page).locator(".hoard-image-adding");
      await adding.waitFor();
      assert.equal((await adding.getByRole("status").textContent())?.trim(), "Fetching the image…");
      assert.equal(await adding.locator("img").count(), 0, "the device never loads the address");
      await adding.getByRole("button", { name: "Cancel" }).waitFor();
      assert.equal(await add.count(), 0, "Add an image closed");
      await shots.take(page, "m4b4-fetching-1280");
      release();
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      await page.unrouteAll();
      const describe = page.getByLabel(DESCRIBE);
      await describe.waitFor();
      await waitFor("the description focused", () => describe.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el) || null);
      await describe.fill("The harbor from the cliffs");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await saved(page);
      const images = await storedImages(made.id);
      assert.equal(images.length, 1);
      assert.equal(images[0]!.alt, "The harbor from the cliffs");
      assert.deepEqual(fetches.map((f) => JSON.parse(f) as unknown), [{ url: harbor }]);
      const got = stub.requests.filter((r) => r.path === "/harbor-typed.png");
      assert.equal(got.length, 1);
      assert.doesNotMatch(String(got[0]!.headers.accept), /avif/);
      assert.deepEqual(outside, [], "no request left the page but to the app");
    } finally {
      await done(context);
    }
  });

  test("an address the server cannot fetch, by a certificate for another name or a name that answers an inward address, says so in the status line and adds nothing", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    stub.picture("wrong.example.org", "/a.png", await picture(32, 24));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Text.");
      for (const address of ["https://wrong.example.org/a.png", "https://inward.example.com/a.png"]) {
        await page.getByRole("button", { name: "Image", exact: true }).click();
        const add = page.getByRole("group", { name: "Add an image" });
        await add.getByLabel("Paste a picture's address").fill(address);
        const asked = stub.lookups.length;
        await add.getByRole("button", { name: "Add", exact: true }).click();
        // An address added clears the last one's words, so the words below are this one's.
        await waitFor("its lookup", () => stub.lookups.slice(asked).some((l) => l.name === new URL(address).hostname) || null);
        await statusLine(page, FETCH_FAILED).waitFor();
        await waitFor("the adding state gone", async () => (await editorOf(page).locator(".hoard-image-adding").count()) === 0 || null);
        await editorOf(page).click();
      }
      await shots.take(page, "m4b4-fetch-failed-1280");
      await saved(page);
      assert.deepEqual(await storedImages(made.id), []);
    } finally {
      await done(context);
    }
  });

  test("pasted HTML from another site keeps its picture, fetched in place after its paragraph with its own description, while a chat app's emoji and a wiki's small icon become their words in the line, and the browser requests none of them", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const quay = stub.picture("photos.example.net", "/quay.jpg", await picture(800, 600, "jpeg", { noisy: true }), "image/jpeg");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    const outside = outsideRequests(page);
    try {
      await editing(page);
      await editorOf(page).click();
      const asked = stub.lookups.length;
      await paste(page, {
        html: `<meta charset="utf-8"><p>Look <img class="c-emoji c-emoji__medium" data-stringify-type="emoji" data-stringify-emoji=":smile:" alt=":smile:" src="https://a.slack-edge.com/production-standard-emoji-assets/14.0/apple-medium/1f604.png"> at <img class="emoji" alt=":anchor:" src="https://cdn.discordapp.com/emojis/1.png" draggable="false"> the <img alt="Information" src="https://wiki.example.org/icons/info.png" width="16" height="16"> quay <img src="${quay}" alt="The quay&#10;at noon"> today.</p>`,
        text: "Look at the quay today.",
      });
      await editorOf(page).getByText("Look :smile: at :anchor: the Information quay today.").waitFor();
      await editorOf(page).locator(".hoard-image-picture").waitFor({ timeout: 30_000 });
      // A pasted picture asks for its description with its field open and without the focus, its own words filled in.
      const describe = page.getByLabel(DESCRIBE);
      await describe.waitFor();
      assert.equal(await describe.inputValue(), "The quay at noon");
      assert.equal(await describe.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el), false);
      await saved(page);
      assert.deepEqual(await blocks(made.id), ["Look :smile: at :anchor: the Information quay today.", "image"]);
      assert.equal(stub.lookups.slice(asked).map((l) => l.name).join(), "photos.example.net", "the emoji and the icon were never fetched");
      assert.deepEqual(outside, [], "no request left the page but to the app");
      await shots.take(page, "m4b4-pasted-fetched-1280");
    } finally {
      await done(context);
    }
  });
});

describe("pasting and dropping pictures", () => {
  test("image files pasted go at the cursor and dropped ones at the drop point, at most 10 with words for the rest, uploaded one at a time, each asking for its description", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("First line.");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Second line.");
      await saved(page);
      const uploads = uploadsOf(page);
      const png = await picture(32, 24);
      // Eleven different pictures, so none is a reuse of another.
      const files = await Promise.all(Array.from({ length: 11 }, async (_, i) => fileOf(`p${i}.png`, "image/png", await flat(32 + i, 24, { color: { r: i * 20, g: 80, b: 120 } }).png().toBuffer())));
      await editorOf(page).getByText("First line.").click();
      // The editor reads the selection the click made once the browser says it changed.
      await sleep(200);
      await paste(page, { files });
      await page.getByText("Only the first 10 images were added.").waitFor();
      await waitFor("10 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 10, 30_000);
      await saved(page);
      assert.equal(uploads.list.length, 10, "ten uploads, the eleventh never sent");
      assert.equal(uploads.overlapped(), false, "one upload at a time");
      const body = (await stored(made.id)).body as { content: Array<{ type: string }> };
      assert.deepEqual(
        body.content.map((n) => n.type),
        ["paragraph", ...Array.from({ length: 10 }, () => "image"), "paragraph"],
        "each after the line that held the cursor, in the order pasted",
      );
      // Pasted images ask for their descriptions without taking the focus from the text.
      assert.equal(await page.getByLabel("Describe this image for someone who can't see it").count(), 10);
      for (let i = 0; i < 10; i++) await page.getByRole("button", { name: "Cancel" }).first().click();

      // A drop inside the second line, near its start, puts the picture before that line, never at the page's end
      // (M4B3-FABLE-03).
      const second = await editorOf(page).getByText("Second line.").boundingBox();
      assert.ok(second);
      await drop(page, { files: [fileOf("dropped.png", "image/png", png)] }, { x: second.x + 12, y: second.y + second.height / 2 });
      await waitFor("11 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 11, 15_000);
      await saved(page);
      const after = (await stored(made.id)).body as { content: Array<{ type: string; content?: Array<{ text?: string }> }> };
      assert.deepEqual(
        after.content.map((n) => (n.type === "paragraph" ? n.content?.[0]?.text : n.type)),
        ["First line.", ...Array.from({ length: 11 }, () => "image"), "Second line."],
        "the dropped picture stands before its line, the page ending with the line",
      );
      // An SVG file is refused before it is sent.
      const sent = uploads.list.length;
      await paste(page, { files: [fileOf("x.svg", "image/svg+xml", Buffer.from("<svg/>"))] });
      await page.getByText("SVG images aren't supported. Use a JPEG, PNG, WebP or GIF image.").waitFor();
      assert.equal(uploads.list.length, sent);
    } finally {
      await done(context);
    }
  });

  test("pasted HTML keeps each picture in its place: Hoard's own copy by its ID in its campaign and budget, a data: picture uploaded, a picture in a line after its paragraph, descriptions cleaned, an address that is not https: dropped with words, and a list item and a table cell each holding theirs", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const source = await newPage(dm, campaign.id, "Saltmere");
    const kept = await uploaded(dm, campaign.id, source.id, await picture(200, 100));
    await savedBody(dm, campaign.id, source.id, { type: "doc", content: [{ type: "image", attrs: { asset: kept.id, alt: "The harbor" } }] });
    const made = await newPage(dm, campaign.id, "Vel");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${source.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).locator(".hoard-image-picture").click();
      const { html } = await copied(page);
      // Hoard's copy names the image, its campaign and its budget, and no address.
      assert.match(html, new RegExp(`data-hoard-image="${kept.id}"`));
      assert.match(html, new RegExp(`data-hoard-campaign="${campaign.id}"`));
      assert.match(html, /data-hoard-owner="dms"/);
      assert.doesNotMatch(html, /src=/);
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${made.id}`);
      await editing(page);
      const uploads = uploadsOf(page);
      const data = `data:image/png;base64,${(await picture(30, 20)).toString("base64")}`;
      await editorOf(page).click();
      await paste(page, {
        html: `${html}<p>Before <img src="${data}" alt="zero​width"> after</p><p>A map<img src="http://example.com/map.png" alt="map"></p><ul><li><p>item</p><img src="${data}" alt="in a\nlist"></li></ul><table><tr><td><img src="${data}" alt="cell"></td></tr></table>`,
        text: "pasted",
      });
      await page.getByText("Some pasted images couldn't be added. Upload them instead.").waitFor();
      await waitFor("the pictures", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 4, 30_000);
      await saved(page);
      const images = await storedImages(made.id);
      assert.equal(images.length, 4);
      assert.deepEqual(images[0], { asset: kept.id, alt: "The harbor" }, "kept by its ID");
      assert.deepEqual(images.slice(1).map((i) => i.alt), ["zero​width", "in a list", "cell"], "a U+200B kept, a line break cleaned");
      assert.equal(new Set(images.slice(1).map((i) => i.asset)).size, 1, "one picture's bytes made one image, reused");
      assert.equal(uploads.list.length, 3, "the kept copy is not uploaded, and the outside address never sent");
      const body = (await stored(made.id)).body as { content: Array<{ type: string; content?: Array<{ type: string; content?: unknown[] }> }> };
      assert.deepEqual(
        body.content.map((n) => n.type),
        ["image", "paragraph", "image", "paragraph", "bulletList", "table"],
        "a picture in a line comes after its paragraph, which stays whole",
      );
      assert.deepEqual(body.content[4]!.content![0]!.content!.map((n) => (n as { type: string }).type), ["paragraph", "image"], "the list item holds its picture");
      assert.match(JSON.stringify(body.content[5]), /"image"/, "the cell holds its picture");
      assert.match(JSON.stringify(body.content[1]), /Before {2}after/);
      assert.deepEqual(await uses(made.id), [kept.id, images[1]!.asset].sort());
    } finally {
      await done(context);
    }
  });

  test("hostile HTML with srcset, javascript:, blob: of another origin and SVG loads nothing and adds nothing, a paste the bounds refuse sends nothing, and no request leaves the page but to the app's own routes", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    const outside: string[] = [];
    page.on("request", (req) => {
      if (!req.url().startsWith(server.origin) && !req.url().startsWith("data:") && !req.url().startsWith("blob:")) outside.push(req.url());
    });
    try {
      await editing(page);
      const uploads = uploadsOf(page);
      await editorOf(page).click();
      await page.keyboard.type("Text.");
      const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString("base64")}`;
      await paste(page, {
        html: `<p>x<img src="javascript:alert(1)"><img src="blob:https://evil.example/1"><img src="${svg}"><img src="//evil.example/c.png"></p>`,
        text: "x",
      });
      await page.getByText("Some pasted images couldn't be added. Upload them instead.").waitFor();
      await saved(page);
      assert.deepEqual(await storedImages(made.id), []);
      // An https: picture is fetched by the server alone, its srcset never, and one whose name answers an inward address is refused.
      const asked = stub.requests.length;
      await paste(page, { html: '<p>y<img src="https://inward.example.com/a.png" srcset="https://pictures.example.com/b.png 2x" onerror="alert(1)"></p>', text: "y" });
      await statusLine(page, "That address didn't give an image the server could fetch. Download the image and upload it instead.").waitFor();
      assert.equal(stub.requests.length, asked, "nothing asked of a host behind an inward address, and no srcset");
      assert.deepEqual(await storedImages(made.id), []);
      // A table past the body's 20 columns, a picture in a cell: refused whole, with no upload.
      const data = `data:image/png;base64,${(await picture(8, 8)).toString("base64")}`;
      const wide = `<table><tr><td><img src="${data}"></td>${"<td>x</td>".repeat(20)}</tr></table>`;
      await paste(page, { html: wide, text: "wide" });
      await page.getByText("That's too much to paste into one page.").waitFor();
      await sleep(500);
      assert.equal(uploads.list.length, 0, "a refused paste sends nothing");
      assert.equal(await editorOf(page).locator(".hoard-image-adding").count(), 0);
      assert.deepEqual(outside, [], "no request left the app");
    } finally {
      await done(context);
    }
  });
});

describe("pictures the server never decodes", () => {
  test("an AVIF and a WebP the server never decodes go as the browser's drawing, a WebP refused anyway is drawn and sent once more, and an AVIF the browser cannot decode is refused with words", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Pictures.");
      const jpeg = (b: { head: Buffer } | undefined) => b !== undefined && b.head[0] === 0xff && b.head[1] === 0xd8;
      const png = (b: { head: Buffer } | undefined) => b !== undefined && b.head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const riff = (b: { head: Buffer } | undefined) => b !== undefined && b.head.subarray(0, 4).toString("latin1") === "RIFF";
      const pictures = async (n: number) => waitFor(`${n} pictures`, async () => (await editorOf(page).locator(".hoard-image-picture").count()) === n || null, 15_000);

      // An AVIF smaller than its drawing goes as the drawing all the same.
      const avif = await picture(64, 48, "avif");
      await choose(page, { name: "a.avif", mimeType: "image/avif", buffer: avif });
      await pictures(1);
      let sent = await sentPictures(page);
      assert.ok(jpeg(sent[0]), "the AVIF went as a JPEG drawing");
      assert.ok(sent[0]!.size > avif.length, "though larger than the original");

      // A lossless WebP with transparency goes as a PNG drawing.
      await choose(page, { name: "b.webp", mimeType: "image/webp", buffer: await flat(64, 48, { channels: 4, color: { r: 200, g: 120, b: 40, alpha: 0.5 } }).webp({ lossless: true }).toBuffer() });
      await pictures(2);
      sent = await sentPictures(page);
      assert.ok(png(sent[1]), "the lossless WebP went as a PNG drawing");

      // A lossy opaque WebP goes as it is, and a server that refuses it anyway gets the drawing once more.
      let refusals = 0;
      await page.route("**/pages/*/images", async (route) => {
        if (refusals++ === 0) await route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "unsupported_webp" }) });
        else await route.continue();
      });
      await choose(page, { name: "c.webp", mimeType: "image/webp", buffer: await picture(64, 48, "webp") });
      await pictures(3);
      sent = await sentPictures(page);
      assert.ok(riff(sent[2]), "sent as it was first");
      assert.ok(jpeg(sent[3]), "then as a JPEG drawing");
      await page.unrouteAll();

      // An AVIF the browser cannot decode goes as it is, and the server's words ask for a JPEG or PNG.
      const fake = ftypFile("avif", ["mif1", "miaf"]);
      await choose(page, { name: "d.avif", mimeType: "image/avif", buffer: fake });
      await page.getByText("That image is AVIF or HEIC, which the server can't read. Save it as a JPEG or PNG, then try again.").waitFor();
      sent = await sentPictures(page);
      assert.equal(sent.length, 5);
      assert.ok(sent[4]!.head.equals(fake.subarray(0, 16)) && sent[4]!.size === fake.length, "sent as it is");
      assert.equal(await editorOf(page).locator(".hoard-image-adding").count(), 0);
      for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Cancel" }).first().click();
      await saved(page);
      assert.equal((await storedImages(made.id)).length, 3);
    } finally {
      await done(context);
    }
  });
});

describe("offline, device copies and held saves", () => {
  test("offline, Image says why it is off and a pasted file says it wasn't added, and an upload the connection cuts says it was interrupted", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Offline.");
      await saved(page);
      const uploads = uploadsOf(page);
      await context.setOffline(true);
      const image = page.getByRole("button", { name: "Image", exact: true });
      await waitFor("Image off", async () => (await image.getAttribute("aria-disabled")) === "true" || null);
      // Off, it still takes a click to say why: aria-disabled, not disabled.
      await image.click({ force: true });
      await page.getByText("You can add images once you're back online.").waitFor();
      assert.equal(await page.getByRole("group", { name: "Add an image" }).count(), 0, "Add an image stays shut");
      await editorOf(page).click();
      await paste(page, { files: [fileOf("p.png", "image/png", await picture(20, 20))] });
      await page.getByText("You're offline, so the image wasn't added.").waitFor();
      assert.equal(uploads.list.length, 0);

      await context.setOffline(false);
      await waitFor("Image on", async () => (await image.getAttribute("aria-disabled")) === null || null);
      await page.route("**/pages/*/images", (route) => route.abort("internetdisconnected"));
      await choose(page, { name: "p.png", mimeType: "image/png", buffer: await picture(20, 20) });
      await page.getByText("The upload was interrupted. Try again.").waitFor();
      assert.equal(await editorOf(page).locator(".hoard-image-adding").count(), 0);
      await page.unrouteAll();
      await saved(page);
      assert.deepEqual(await storedImages(made.id), []);
    } finally {
      await done(context);
    }
  });

  test("the adding state never reaches a save, a copy, the device or another tab, and a device copy holds the image's ID and description alone", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const { context, page } = await open(LAPTOP, path, dm);
    try {
      await editing(page);
      const other = await openPage(context, path);
      await editorOf(page).click();
      await page.keyboard.type("Before.");
      const saves = savesOf(page);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/pages/*/images", async (route) => {
        await held;
        await route.continue();
      });
      await choose(page, { name: "lantern.png", mimeType: "image/png", buffer: await picture(120, 90) });
      await editorOf(page).locator(".hoard-image-adding").waitFor();
      // A save, a copy and the device while the picture uploads.
      await editorOf(page).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" After.");
      await saved(page);
      await page.keyboard.press("ControlOrMeta+a");
      const copy = await copied(page);
      for (const mark of ["hoard-image-adding", "blob:", "Uploading", "paste:"]) assert.ok(!copy.html.includes(mark), `the copy holds ${mark}`);
      await deviceHoldsNoPicture(page);
      assert.equal(await other.locator(".hoard-image-adding").count(), 0, "another tab never shows it");
      release();
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      await page.getByLabel(DESCRIBE).fill("A lantern on the quay");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await saved(page);
      const [image] = await storedImages(made.id);
      assert.ok(image);
      assert.ok(saves.length >= 2, "saves went while the picture uploaded and after");
      for (const save of saves) for (const mark of ["hoard-image-adding", "blob:", "paste:", "Uploading"]) assert.ok(!save.includes(mark), `a save holds ${mark}`);
      await page.unrouteAll();

      // Offline, a new description waits in a device copy, which names the image and its description and nothing more.
      await context.setOffline(true);
      await editorOf(page).locator(".hoard-image-picture").click();
      await page.getByRole("button", { name: "Description", exact: true }).click();
      await page.getByLabel(DESCRIBE).fill("A lantern lit on the quay");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await waitFor("the offline status", async () => (await status(page)) === "Offline, saved on this device" || null);
      const kept = await waitFor("the device copy", async () => {
        const held = await deviceHoldsNoPicture(page);
        return held.includes("A lantern lit on the quay") ? held : null;
      });
      assert.ok(kept.includes(image.asset), "the copy names the image by its ID");
      await context.setOffline(false);
      await saved(page);
      assert.deepEqual(await storedImages(made.id), [{ asset: image.asset, alt: "A lantern lit on the quay" }]);
      await other.reload();
      await loaded(other, 1);
      assert.equal(await other.locator(".hoard-image-adding").count(), 0);
    } finally {
      await done(context);
    }
  });

  test("a copy of an image swept since holds the save with Remove image, as it is typed and as a copy waiting on the device, and removing it saves", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const source = await newPage(dm, campaign.id, "Saltmere");
    const first = await uploaded(dm, campaign.id, source.id, await picture(40, 30));
    const second = await uploaded(dm, campaign.id, source.id, await flat(41, 30).png().toBuffer());
    await swept(campaign.id, [first.id, second.id]);
    const made = await newPage(dm, campaign.id, "Vel");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const { context, page } = await open(LAPTOP, path, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Notes.");
      await saved(page);
      // Kept by its ID, as a copy in the same campaign and budget is, and refused by the save.
      await paste(page, { html: hoardCopy(first.id, campaign.id, "dms", "The old map"), text: "" });
      await page.getByText(IMAGE_HELD).waitFor();
      await editorOf(page).getByText("This image isn't available.").waitFor();
      await heldRemove(page).click();
      await saved(page);
      assert.deepEqual(await storedImages(made.id), []);
      assert.match(JSON.stringify((await stored(made.id)).body), /Notes\./);
      // With the image gone the page is as stored, so no save goes, and the device keeps nothing waiting.
      await waitFor("no copy waiting", async () => (await drafts(page)).every((d) => !d.includes('"stuck"') || d.includes('"edits":null')) || null);

      // Offline, the same waits on the device, and the page opened again holds it with Remove image.
      await context.setOffline(true);
      await editorOf(page).getByText("Notes.").click();
      await page.keyboard.press("End");
      await page.keyboard.type(" Written offline.");
      await paste(page, { html: hoardCopy(second.id, campaign.id, "dms", "The new map"), text: "" });
      await editorOf(page).getByText("This image isn't available.").waitFor();
      await waitFor("the offline status", async () => (await status(page)) === "Offline, saved on this device" || null);
      await waitFor("the copy", async () => (await drafts(page)).some((d) => d.includes("Written offline.") && d.includes(second.id)) || null);
      await page.close();
      await context.setOffline(false);
      const again = await openPage(context, path);
      await again.getByText(IMAGE_HELD).waitFor();
      await heldRemove(again).click();
      await saved(again);
      assert.deepEqual(await storedImages(made.id), []);
      assert.match(JSON.stringify((await stored(made.id)).body), /Written offline\./);
    } finally {
      await done(context);
    }
  });
});

describe("copies across budgets and campaigns", () => {
  test("Hoard's own copy is uploaded again from a DM page to a DM page and from a Player's own page to her own page in another campaign, as a new image of that page's budget", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const vel = await newCampaign(server, dm, "Lanterns of Vel");
    const kell = await newCampaign(server, dm, "Ashes of Kell");
    for (const c of [vel, kell]) await addMember(c.id, bree.email, "player");
    const dmVel = await newPage(dm, vel.id, "Saltmere");
    const harbor = await uploaded(dm, vel.id, dmVel.id, await picture(120, 80));
    await savedBody(dm, vel.id, dmVel.id, { type: "doc", content: [{ type: "image", attrs: { asset: harbor.id, alt: "The harbor" } }] });
    const dmKell = await newPage(dm, kell.id, "Kell");
    const breeVel = await newPage(bree, vel.id, "Bree's notes");
    const sketch = await uploaded(bree, vel.id, breeVel.id, await flat(90, 60, { color: { r: 10, g: 160, b: 90 } }).png().toBuffer());
    await savedBody(bree, vel.id, breeVel.id, { type: "doc", content: [{ type: "image", attrs: { asset: sketch.id, alt: "My sketch" } }] });
    const breeKell = await newPage(bree, kell.id, "Bree's notes");

    const across = async (size: Size, account: TestAccount, from: string, to: string, pageId: string) => {
      const { context, page } = await open(size, from, account);
      try {
        await editing(page);
        await press(size, editorOf(page).locator(".hoard-image-picture"));
        const { html } = await copied(page);
        assert.match(html, /data-hoard-image=/);
        await page.goto(server.origin + to);
        await editing(page);
        await press(size, editorOf(page));
        await paste(page, { html, text: "" });
        await loaded(page, 1);
        await saved(page);
        return await storedImages(pageId);
      } finally {
        await done(context);
      }
    };
    const dmCopy = await across(LAPTOP, dm, `/c/${vel.id}/pages/${dmVel.id}`, `/c/${kell.id}/pages/${dmKell.id}`, dmKell.id);
    assert.equal(dmCopy.length, 1);
    assert.notEqual(dmCopy[0]!.asset, harbor.id, "a new image");
    assert.equal(dmCopy[0]!.alt, "The harbor");
    assert.deepEqual(await owners([dmCopy[0]!.asset]), [{ campaign: kell.id, owner: null }], "in the other campaign, the DMs' budget");
    const breeCopy = await across(PHONE, bree, `/c/${vel.id}/pages/${breeVel.id}`, `/c/${kell.id}/pages/${breeKell.id}`, breeKell.id);
    assert.equal(breeCopy.length, 1);
    assert.notEqual(breeCopy[0]!.asset, sketch.id);
    assert.deepEqual(await owners([breeCopy[0]!.asset]), [{ campaign: kell.id, owner: await accountId(bree) }], "in the other campaign, Bree's own budget");
  });
});

describe("flows end to end", () => {
  test("a DM adds images from a file, a paste and a drop, describes them and duplicates the page, shares it with Bree, who sees them and copies one into her own page beside a picture of her own, previews as Bree and as a Viewer, and hides it again, after which Bree's image answers 404", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const vale = await signedUpAccount(server, { displayName: "Vale" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, bree.email, "player");
    await addMember(campaign.id, vale.email, "viewer");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const mira = await open(LAPTOP, path, dm);
    const breeTab = await open(PHONE, `/c/${campaign.id}`, bree);
    try {
      const page = mira.page;
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("The harbor.");
      await choose(page, { name: "harbor.png", mimeType: "image/png", buffer: await picture(640, 480) });
      await page.getByLabel(DESCRIBE).fill("The harbor at dusk");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await loaded(page, 1);
      await paste(page, { files: [fileOf("lantern.png", "image/png", await flat(300, 400, { color: { r: 220, g: 170, b: 40 } }).png().toBuffer())] });
      await loaded(page, 2);
      await page.getByLabel(DESCRIBE).fill("A lantern");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const line = await editorOf(page).getByText("The harbor.").boundingBox();
      assert.ok(line);
      await drop(page, { files: [fileOf("quay.png", "image/png", await flat(500, 200, { color: { r: 60, g: 60, b: 70 } }).png().toBuffer())] }, { x: line.x + 4, y: line.y + line.height - 2 });
      await loaded(page, 3);
      await page.getByRole("button", { name: "Cancel" }).click();
      await editorOf(page).getByRole("button", { name: "Add a description" }).waitFor();
      await saved(page);
      const images = await storedImages(made.id);
      assert.equal(images.length, 3);
      assert.deepEqual(images.map((i) => i.alt).sort(), ["", "A lantern", "The harbor at dusk"]);
      assert.deepEqual(await uses(made.id), images.map((i) => i.asset).sort());

      // Duplicate: the copy's images are the page's own.
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByRole("group", { name: "Page actions" }).getByRole("button", { name: "Duplicate", exact: true }).click();
      await waitFor("the copy", () => !page.url().endsWith(made.id) || null);
      const copyId = /\/pages\/([0-9a-f-]{36})$/.exec(new URL(page.url()).pathname)![1]!;
      await loaded(page, 3);
      assert.deepEqual(await uses(copyId), await uses(made.id));
      await page.goto(server.origin + path);
      await editing(page);

      // Shared with the party, Bree sees them.
      assert.equal((await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${made.id}/audience`, { audience: "party" })).status, 200);
      const b = breeTab.page;
      await b.goto(server.origin + path);
      await loaded(b, 3);
      assert.deepEqual(await b.locator(".hoard-image-picture").evaluateAll((els) => els.map((el) => el.getAttribute("alt"))), images.map((i) => i.alt));
      const breeSees = await b.locator(".hoard-image-picture").first().getAttribute("src");
      assert.ok(breeSees);

      // She copies the harbor into her own page, beside a picture of her own.
      await press(PHONE, b.locator(".hoard-image-picture").first());
      const { html } = await copied(b);
      assert.match(html, /data-hoard-owner="dms"/);
      const own = await newPage(bree, campaign.id, "Bree's notes");
      await b.goto(`${server.origin}/c/${campaign.id}/pages/${own.id}`);
      await editing(b);
      await press(PHONE, editorOf(b));
      await b.keyboard.type("My notes.");
      await press(PHONE, b.getByRole("button", { name: "Image", exact: true }));
      await b.getByRole("dialog", { name: "Add an image" }).waitFor();
      await b.locator('input[type="file"]').setInputFiles({ name: "mine.png", mimeType: "image/png", buffer: await flat(200, 300, { color: { r: 120, g: 30, b: 160 } }).png().toBuffer() });
      await loaded(b, 1);
      await press(PHONE, b.getByRole("button", { name: "Cancel" }));
      await press(PHONE, editorOf(b).getByText("My notes."));
      await sleep(200);
      await paste(b, { html, text: "" });
      await loaded(b, 2);
      await saved(b);
      const hers = await storedImages(own.id);
      assert.equal(hers.length, 2);
      assert.ok(!hers.some((i) => images.some((d) => d.asset === i.asset)), "the party's picture is a new image of hers");
      for (const o of await owners(hers.map((i) => i.asset))) assert.deepEqual(o, { campaign: campaign.id, owner: await accountId(bree) });

      // Previews as Bree and as a Viewer name the viewer in each picture's address.
      for (const who of ["Preview as Bree", "Preview as a Viewer, what the party sees"]) {
        await page.getByRole("button", { name: "Page actions" }).click();
        await page.getByRole("button", { name: "Preview as", exact: true }).click();
        await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: who, exact: true }).click();
        await waitFor(`${who}'s pictures`, async () => {
          const srcs = await page.locator(".hoard-image-picture").evaluateAll((els) => els.map((el) => el.getAttribute("src") ?? ""));
          return (srcs.length === 3 && srcs.every((src) => /[?&]preview=/.test(src))) || null;
        });
        await loaded(page, 3);
        await page.goto(server.origin + path);
        await editing(page);
      }

      // Hidden again, Bree's image answers 404.
      assert.equal((await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${made.id}/audience`, { audience: "dms" })).status, 200);
      const res = await fetch(new URL(breeSees, server.origin), { headers: { cookie: `hoard=${bree.cookie}` } });
      assert.equal(res.status, 404);
    } finally {
      await done(breeTab.context);
      await done(mira.context);
    }
  });
});

/** The stored body's blocks, a paragraph by its text and an image as "image". */
async function blocks(pageId: string): Promise<string[]> {
  const body = (await stored(pageId)).body as { content: Array<{ type: string; content?: Array<{ text?: string }> }> };
  return body.content.map((n) => (n.type === "paragraph" ? (n.content?.map((c) => c.text ?? "").join("") ?? "") : n.type));
}

/** The status line's words above the bar. */
function statusLine(page: Page, words: string): Locator {
  return page.getByRole("status").filter({ hasText: words });
}

describe("where images land and what they say (review round 1)", () => {
  test("a picture picked on an empty page goes before the empty line, and after its description the next key types below it (D-261211-25)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await press(LAPTOP, editorOf(page));
      await press(LAPTOP, page.getByRole("button", { name: "Image", exact: true }));
      await page.locator('input[type="file"]').setInputFiles({ name: "harbor.png", mimeType: "image/png", buffer: await picture(64, 48) });
      await page.getByLabel(DESCRIBE).fill("The harbor");
      await press(LAPTOP, page.getByRole("button", { name: "Save", exact: true }));
      // Save gives the text the focus back on the next frame, with the cursor in the line below the image.
      await waitFor("the text focused", () => editorOf(page).evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el) || null);
      await page.keyboard.type("Below.");
      await editorOf(page).getByText("Below.").waitFor();
      await saved(page);
      assert.deepEqual(await blocks(made.id), ["image", "Below."]);
      assert.deepEqual(await storedImages(made.id).then((i) => i.map((x) => x.alt)), ["The harbor"]);
    } finally {
      await done(context);
    }
  });

  test("on a phone, a picture picked on an empty page goes before the empty line, which a tap then types in", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await press(PHONE, editorOf(page));
      await press(PHONE, page.getByRole("button", { name: "Image", exact: true }));
      await page.getByRole("dialog", { name: "Add an image" }).waitFor();
      await page.locator('input[type="file"]').setInputFiles({ name: "harbor.png", mimeType: "image/png", buffer: await picture(64, 48) });
      await page.getByLabel(DESCRIBE).fill("The harbor");
      await press(PHONE, page.getByRole("button", { name: "Save", exact: true }));
      await press(PHONE, editorOf(page).locator("p").last());
      await sleep(200);
      await page.keyboard.type("Below.");
      await editorOf(page).getByText("Below.").waitFor();
      await saved(page);
      assert.deepEqual(await blocks(made.id), ["image", "Below."]);
      assert.deepEqual(await storedImages(made.id).then((i) => i.map((x) => x.alt)), ["The harbor"]);
    } finally {
      await done(context);
    }
  });

  test("three files pasted on an empty line all land before it, in order, and typing goes below them (M4B3-FABLE-02)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      const files = await Promise.all([0, 1, 2].map(async (i) => fileOf(`p${i}.png`, "image/png", await flat(30 + i, 20, { color: { r: 60 * i, g: 90, b: 140 } }).png().toBuffer())));
      await paste(page, { files });
      await waitFor("3 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 3 || null, 30_000);
      await editorOf(page).locator("p").last().click();
      await page.keyboard.type("Below.");
      await saved(page);
      assert.deepEqual(await blocks(made.id), ["image", "image", "image", "Below."]);
    } finally {
      await done(context);
    }
  });

  test("words outlast the images that land after them: the first ten's, a refusal's, the busy wait's, and an animated picture the browser drew (M4B3-FABLE-04, M4B3-FABLE-14)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Pictures.");
      await saved(page);
      const files = await Promise.all(Array.from({ length: 11 }, async (_, i) => fileOf(`p${i}.png`, "image/png", await flat(20 + i, 20, { color: { r: i * 20, g: 30, b: 90 } }).png().toBuffer())));
      await paste(page, { files });
      await waitFor("10 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 10 || null, 30_000);
      assert.equal(await statusLine(page, "Only the first 10 images were added.").count(), 1, "the words stay once all ten landed");
      for (let i = 0; i < 10; i++) await page.getByRole("button", { name: "Cancel" }).first().click();

      // The second of three is refused, and its words stay as the third lands.
      let n = 0;
      await page.route("**/pages/*/images", async (route) => {
        if (++n === 2) await route.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "too_large" }) });
        else await route.continue();
      });
      const three = await Promise.all([0, 1, 2].map(async (i) => fileOf(`q${i}.png`, "image/png", await flat(40 + i, 20, { color: { r: 200, g: i * 60, b: 10 } }).png().toBuffer())));
      await paste(page, { files: three });
      await waitFor("12 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 12 || null, 30_000);
      await statusLine(page, "That image is over 10 MB. Try a smaller one.").waitFor();
      await page.unrouteAll();
      for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Cancel" }).first().click();

      // A busy server is asked again, and the status line says so while it waits.
      let busy = true;
      await page.route("**/pages/*/images", async (route) => {
        if (busy) {
          busy = false;
          await route.fulfill({ status: 503, contentType: "application/json", headers: { "retry-after": "2" }, body: JSON.stringify({ error: "busy" }) });
        } else await route.continue();
      });
      await choose(page, { name: "busy.png", mimeType: "image/png", buffer: await picture(33, 21) });
      await statusLine(page, "The server is busy. Trying again…").waitFor();
      await waitFor("13 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 13 || null, 30_000);
      await page.unrouteAll();
      await page.getByRole("button", { name: "Cancel" }).first().click();

      // An animated WebP of lossless frames, which the browser draws as its first frame, says so as the server would.
      await choose(page, { name: "lanterns.webp", mimeType: "image/webp", buffer: await animatedWebp(2, 16, 16, "lossless") });
      await statusLine(page, "An animated image keeps its first frame.").waitFor();
      await waitFor("14 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 14 || null, 30_000);
      const sent = await sentPictures(page);
      assert.equal(sent.at(-1)!.head.subarray(0, 4).toString("latin1") === "RIFF", false, "sent as the browser's drawing");
    } finally {
      await done(context);
    }
  });

  test("Image from / adds a picture online and says why it can't offline", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("/");
      await page.getByRole("option", { name: "Image" }).click();
      await page.getByRole("group", { name: "Add an image" }).getByRole("button", { name: "Choose a picture" }).waitFor();
      await page.locator('input[type="file"]').setInputFiles({ name: "slash.png", mimeType: "image/png", buffer: await picture(40, 30) });
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      await page.getByRole("button", { name: "Cancel" }).first().click();
      await saved(page);
      assert.equal((await storedImages(made.id)).length, 1);

      await context.setOffline(true);
      await editorOf(page).locator("p").last().click();
      await page.keyboard.type("/");
      await page.getByRole("option", { name: "Image" }).click();
      await statusLine(page, "You can add images once you're back online.").waitFor();
      assert.equal(await page.getByRole("group", { name: "Add an image" }).count(), 0);
      await context.setOffline(false);
    } finally {
      await done(context);
    }
  });

  test("a clipboard of files counts its files with no text or no HTML, so a Finder copy adds the picture, while Word's text and picture pastes text (D-261211-24)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Start.");
      const uploads = uploadsOf(page);
      const png = fileOf("harbor.png", "image/png", await picture(30, 20));
      // Finder: the file with its name as text and no HTML.
      await paste(page, { files: [png], text: "harbor.png" });
      await waitFor("1 image", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 1 || null, 15_000);
      // A browser's Copy image: the file with HTML and no text.
      await paste(page, { files: [fileOf("other.png", "image/png", await picture(31, 20))], html: '<img src="https://example.com/other.png">' });
      await waitFor("2 images", async () => (await editorOf(page).locator(".hoard-image-picture").count()) === 2 || null, 15_000);
      // Word: text and HTML beside the picture, so the text is what goes in.
      await editorOf(page).getByText("Start.").click();
      await page.keyboard.press("End");
      await paste(page, { files: [fileOf("word.png", "image/png", await picture(32, 20))], html: "<p>From Word</p>", text: "From Word" });
      await editorOf(page).getByText("From Word").waitFor();
      await sleep(500);
      assert.equal(uploads.list.length, 2);
      await saved(page);
      assert.equal((await blocks(made.id)).filter((b) => b === "image").length, 2);
      assert.ok(!(await blocks(made.id)).some((b) => b.includes("harbor.png")), "no file name as text");
    } finally {
      await done(context);
    }
  });

  test("a picture alone pasted inside a line leaves the line whole, added after it or dropped with words (M4B3-OPUS-05)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Hello");
      await saved(page);
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await paste(page, { html: '<img src="http://example.com/a.png">', text: "" });
      await statusLine(page, "Some pasted images couldn't be added. Upload them instead.").waitFor();
      await sleep(300);
      assert.deepEqual(await blocks(made.id), ["Hello"]);
      assert.equal(await editorOf(page).locator("p").count(), 1, "the line is not split");
      const data = `data:image/png;base64,${(await picture(12, 12)).toString("base64")}`;
      await paste(page, { html: `<img src="${data}">`, text: "" });
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      await saved(page);
      assert.deepEqual(await blocks(made.id), ["Hello", "image"]);
    } finally {
      await done(context);
    }
  });

  test("a picked file past the page's 100 images says so in words about images", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const { rows } = await db.query<{ id: string }>(
      `insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by)
       select $1, gen_random_uuid(), null, sha256(gen_random_uuid()::text::bytea), 1, 10, 10, false, false, 9216, null from generate_series(1, 100)
       returning id`,
      [campaign.id],
    );
    await savedBody(dm, campaign.id, made.id, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Full." }] }, ...rows.map((r) => ({ type: "image", attrs: { asset: r.id, alt: "" } }))] });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).getByText("Full.").click();
      const uploads = uploadsOf(page);
      await choose(page, { name: "one-more.png", mimeType: "image/png", buffer: await picture(20, 20) });
      await page.getByText("A page holds up to 100 images.").waitFor();
      assert.equal(uploads.list.length, 0);
    } finally {
      await done(context);
    }
  });

  test("an upload still on its way when another tab takes the page, or when the editor halts, ends with the interrupted words and places nothing (D-261211-23)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const context = await newContext(LAPTOP, dm);
    try {
      const first = await openPage(context, path);
      await editing(first);
      await editorOf(first).click();
      await first.keyboard.type("Moving.");
      await saved(first);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await first.route("**/pages/*/images", async (route) => {
        await held;
        await route.continue().catch(() => undefined);
      });
      await choose(first, { name: "a.png", mimeType: "image/png", buffer: await picture(30, 20) });
      await editorOf(first).locator(".hoard-image-adding").waitFor();
      const second = await openPage(context, path);
      await second.getByText("This page is open for editing in another tab.").waitFor();
      await second.getByRole("button", { name: "Edit here" }).click();
      await first.getByText("Editing moved to another tab.").waitFor();
      await statusLine(first, "The upload was interrupted. Try again.").waitFor();
      assert.equal(await editorOf(first).locator(".hoard-image-adding").count(), 0);
      release();
      await sleep(500);
      assert.equal(await editorOf(first).locator(".hoard-image-picture").count(), 0, "the answer placed nothing");
      assert.deepEqual(await storedImages(made.id), []);
      await first.close();

      // The editor halts as the campaign is archived under it.
      await editing(second);
      let again!: () => void;
      const waiting = new Promise<void>((resolve) => (again = resolve));
      await second.route("**/pages/*/images", async (route) => {
        await waiting;
        await route.continue().catch(() => undefined);
      });
      await choose(second, { name: "b.png", mimeType: "image/png", buffer: await picture(31, 20) });
      await editorOf(second).locator(".hoard-image-adding").waitFor();
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await editorOf(second).getByText("Moving.").click();
      await second.keyboard.press("End");
      await second.keyboard.type(" Halted.");
      await statusLine(second, "The upload was interrupted. Try again.").waitFor({ timeout: 20_000 });
      again();
      await sleep(500);
      assert.equal(await editorOf(second).locator(".hoard-image-picture").count(), 0);
      assert.deepEqual(await storedImages(made.id), []);
    } finally {
      await done(context);
    }
  });
});

/** A display name of 40 characters, the longest one may be. */
const LONG_NAME = "Mirabel Ashgrove of the Lantern Road Vel";
/** A description of 300 code points, the longest one may be. */
const LONG_DESCRIPTION = `${"The harbor of Saltmere at dusk, lanterns along the quay and gulls over the water, ".repeat(4).slice(0, 299)}s`;

describe("narrow screens", () => {
  for (const size of [...WIDTHS, LAPTOP]) {
    test(`a panoramic and a portrait picture, the chip, the image's bar, the description at its longest, Add an image, the adding and fetching states, and an image that isn't available with the held line fit at ${size.width} px`, async () => {
      assert.equal([...LONG_NAME].length, 40);
      assert.equal([...LONG_DESCRIPTION].length, 300);
      const dm = await signedUpAccount(server, { displayName: LONG_NAME });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "Saltmere");
      const wide = await uploaded(dm, campaign.id, made.id, await flat(2400, 300, { color: { r: 30, g: 90, b: 140 } }).png().toBuffer());
      const tall = await uploaded(dm, campaign.id, made.id, await flat(300, 1500, { color: { r: 140, g: 90, b: 30 } }).png().toBuffer());
      const gone = await uploaded(dm, campaign.id, made.id, await flat(50, 50).png().toBuffer());
      await swept(campaign.id, [gone.id]);
      await savedBody(dm, campaign.id, made.id, {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "The harbor." }] },
          { type: "image", attrs: { asset: wide.id, alt: LONG_DESCRIPTION } },
          { type: "image", attrs: { asset: tall.id, alt: "" } },
        ],
      });
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await editing(page);
        await loaded(page, 2);
        await editorOf(page).getByRole("button", { name: "Add a description" }).waitFor();
        await layoutOk(page, size, "images");

        await press(size, editorOf(page).locator(".hoard-image-picture").first());
        await page.getByRole("button", { name: "Remove image" }).waitFor();
        await layoutOk(page, size, "image-bar");
        await press(size, page.getByRole("button", { name: "Description", exact: true }));
        await page.getByText("300 of 300").waitFor();
        assert.equal(await page.getByLabel(DESCRIBE).inputValue(), LONG_DESCRIPTION);
        await layoutOk(page, size, "description");
        await press(size, page.getByRole("button", { name: "Cancel" }));

        // Add an image: a sheet from the bottom below 1,024 px, a row under the bar from it.
        // On a phone the bar comes with the cursor.
        if (size.phone) await editorOf(page).getByText("The harbor.").tap();
        await press(size, page.getByRole("button", { name: "Image", exact: true }));
        const add = size.width < 1024 ? page.getByRole("dialog", { name: "Add an image" }) : page.getByRole("group", { name: "Add an image" });
        const choose = add.getByRole("button", { name: "Choose a picture" });
        await choose.waitFor();
        // The sheet gives the focus to its main step, since the address field would open a phone's keyboard over it.
        if (size.width < 1024) assert.ok(await choose.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement), `the focus on Choose a picture at ${size.width} px`);
        await add.getByLabel("Paste a picture's address").waitFor();
        // Over the page the steps end at the right, Cancel and then the main step on the content's edge. In the page they end at the left, the main step first.
        const [main, out, field] = await Promise.all([choose.boundingBox(), add.getByRole("button", { name: "Cancel" }).boundingBox(), add.getByRole("button", { name: "Add", exact: true }).boundingBox()]);
        const typed = await add.getByLabel("Paste a picture's address").boundingBox();
        assert.ok(main !== null && out !== null && field !== null && typed !== null);
        if (size.width < 1024) assert.ok(out.x < main.x && Math.abs(main.x + main.width - field.x - field.width) <= 1, `Cancel, then Choose a picture at the right end at ${size.width} px`);
        else assert.ok(main.x < out.x && Math.abs(main.x - typed.x) <= 1, `Choose a picture at the left edge, then Cancel, at ${size.width} px: ${main.x}, ${typed.x}`);
        assert.ok(await oneLine(add.getByText("Paste a picture's address", { exact: true })), `the field's label on one line at ${size.width} px`);
        await layoutOk(page, size, "add-image");
        // A refusal before sending fits under the field too.
        await add.getByLabel("Paste a picture's address").fill("harbor.png");
        await press(size, add.getByRole("button", { name: "Add", exact: true }));
        await add.getByText("Paste a whole address that starts with https://").waitFor();
        await layoutOk(page, size, "add-image-address");
        await press(size, add.getByRole("button", { name: "Cancel" }));
        await waitFor("Add an image shut", async () => (await add.count()) === 0 || null);

        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        await page.route("**/pages/*/images", async (route) => {
          await held;
          await route.continue().catch(() => undefined);
        });
        await press(size, editorOf(page).getByText("The harbor."));
        await press(size, page.getByRole("button", { name: "Image", exact: true }));
        await page.locator('input[type="file"]').setInputFiles({ name: "quay.png", mimeType: "image/png", buffer: await picture(900, 300) });
        const adding = editorOf(page).locator(".hoard-image-adding");
        await adding.waitFor();
        await layoutOk(page, size, "adding");
        await press(size, adding.getByRole("button", { name: "Cancel" }));
        await waitFor("the adding state gone", async () => (await adding.count()) === 0 || null);
        release();
        await page.unrouteAll();

        // A fetch held on its way: no picture, longer words, and Cancel (M4B4-FABLE-9).
        let releaseFetch!: () => void;
        const heldFetch = new Promise<void>((resolve) => (releaseFetch = resolve));
        await page.route("**/images/fetch", async (route) => {
          await heldFetch;
          await route.continue().catch(() => undefined);
        });
        const quay = stub.picture("pictures.example.com", `/quay-${size.width}.png`, await picture(900, 300));
        await press(size, editorOf(page).getByText("The harbor."));
        await press(size, page.getByRole("button", { name: "Image", exact: true }));
        await add.getByLabel("Paste a picture's address").fill(quay);
        await press(size, add.getByRole("button", { name: "Add", exact: true }));
        const fetching = editorOf(page).locator(".hoard-image-adding");
        await fetching.waitFor();
        assert.equal((await fetching.getByRole("status").textContent())?.trim(), "Fetching the image…");
        await layoutOk(page, size, "fetching");
        await press(size, fetching.getByRole("button", { name: "Cancel" }));
        await waitFor("the fetching state gone", async () => (await fetching.count()) === 0 || null);
        releaseFetch();
        await page.unrouteAll();

        await press(size, editorOf(page).getByText("The harbor."));
        await sleep(200);
        await paste(page, { html: hoardCopy(gone.id, campaign.id, "dms", "The old map"), text: "" });
        await page.getByText(IMAGE_HELD).waitFor();
        await editorOf(page).getByText("This image isn't available.").waitFor();
        await layoutOk(page, size, "held");
        await press(size, heldRemove(page));
        await saved(page);
        assert.equal((await storedImages(made.id)).length, 2);
      } finally {
        await done(context);
      }
    });
  }
});

describe("with adding images by address turned off", () => {
  before(async () => {
    await server.stop();
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { ...egressEnv(), IMAGE_FETCH: "0" } });
    // The sign-ups before this one have spent the address's limit late in the suite.
    await clearLoopbackLimits();
  });

  test("Add an image shows no address field, and a picture pasted from another site is dropped with words and never fetched, while a data: picture is still added", async () => {
    const dm = await signedUpAccount(server, { displayName: "Mira" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "Saltmere");
    const harbor = stub.picture("pictures.example.com", "/harbor-off.png", await picture(64, 48));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editing(page);
      await editorOf(page).click();
      await page.keyboard.type("Text.");
      await page.getByRole("button", { name: "Image", exact: true }).click();
      const add = page.getByRole("group", { name: "Add an image" });
      await add.getByRole("button", { name: "Choose a picture" }).waitFor();
      assert.equal(await add.getByLabel("Paste a picture's address").count(), 0);
      assert.equal(await add.getByText("Paste a picture's address").count(), 0);
      await shots.take(page, "m4b4-off-add-image-1280");
      await add.getByRole("button", { name: "Cancel" }).click();
      const asked = stub.lookups.length;
      const data = `data:image/png;base64,${(await picture(20, 20)).toString("base64")}`;
      await paste(page, { html: `<p>One <img src="${harbor}" alt="Harbor"> two</p><img src="${data}" alt="Dot">`, text: "One two" });
      await statusLine(page, "Some pasted images couldn't be added. Upload them instead.").waitFor();
      await editorOf(page).locator(".hoard-image-picture").waitFor();
      await saved(page);
      assert.equal((await storedImages(made.id)).length, 1, "the data: picture alone");
      assert.equal(stub.lookups.length, asked, "nothing looked up");
    } finally {
      await done(context);
    }
  });
});

describe("browser protections", () => {
  test("no policy violation or Trusted Types error through adding, describing, copying, pasting, dropping, previewing and reading images, and every blob: address revoked", () => {
    assert.deepEqual(seenViolations, []);
    for (const watch of consoles) assert.deepEqual(watch.errors.filter((e) => /trusted|TrustedHTML|TrustedScript|Content Security Policy/i.test(e)), []);
    assert.deepEqual(unrevoked, []);
  });
});
