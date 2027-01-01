import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Keyboard, Locator, Page } from "playwright-core";
import { BODY_MAX_BYTES, checkBody } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { LIVE_VERSION } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { contentSecurityPolicy } from "../server/http/security.ts";
import { startEgressStub, type EgressStub } from "../server/fixtures/egressStub.ts";
import { flat } from "../server/images/testing.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, ROOT, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkOverlaps, checkSideways, checkTargets } from "./layout.ts";

/**
 * The editor in the browser (docs/design/m3-pages.md, sections 5.4 and
 * 5.5, and section 12's rows as far as commit 3 reaches: Browser
 * protections, Flows end to end and Narrow screens for the editor, and the
 * paste half of Editor schema). A DM writes with the bar and `/`, pastes
 * from a word processor and as Markdown, makes outside links, undoes and
 * redoes, and the body saves as they type. Hostile clipboard HTML runs no
 * script, sends no request and renders no attribute, with Turnstile's
 * policy and without. Two tabs pass the lock, a frozen one loses it, two
 * browsers meet a conflict and keep both choices, an edit made offline
 * saves on reconnect, and a browser without Web Locks reads only.
 *
 * The server's ways out go to a stand-in for the egress proxy
 * (server/fixtures/egressStub.ts) that knows no name, so an outside
 * picture in a hostile paste is fetched by no one.
 *
 * Every page here records each `securitypolicyviolation` and every console
 * error, and the last test fails on any.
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
/** Pages whose violations are read before their context closes. */
const watched: Page[] = [];
/** Every violation any page met, by the page's address, for the last test. */
const seenViolations: string[] = [];

/** Closes a context once its pages' violations are recorded. */
async function done(context: BrowserContext): Promise<void> {
  for (const page of context.pages()) for (const v of await violations(page).catch(() => [])) seenViolations.push(`${page.url()}: ${v}`);
  await context.close();
}

before(async () => {
  stub = await startEgressStub();
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { EGRESS_STRICT_PROXY: stub.strictProxy, EGRESS_PUBLIC_PROXY: stub.publicProxy, NODE_EXTRA_CA_CERTS: stub.caPath } });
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

/** Records every Content Security Policy violation the page meets, before any script of its own runs. */
const RECORD_VIOLATIONS = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI + " " + (e.sample || "")));
`;

async function newContext(size: Size, account: TestAccount, opts: { turnstilePolicy?: boolean; noLocks?: boolean } = {}): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, permissions: ["clipboard-read", "clipboard-write"] });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
  if (opts.noLocks) await context.addInitScript("Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true });");
  if (opts.turnstilePolicy) {
    // The page as a server with Turnstile serves it: the same app under the policy that names hoard-turnstile too.
    await context.route(`${server.origin}/c/**`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": contentSecurityPolicy(true) } });
    });
    // Chrome gives a page a route fulfilled no network address, so its checks of local network access refuse the page's
    // live socket to this server on the loopback address, and log each try. A stand-in welcomes it instead, since live
    // editing is not what these tests check.
    await context.routeWebSocket(/\/api\/campaigns\/[^/]+\/live$/, (ws) => {
      ws.onMessage((message) => {
        const t = (JSON.parse(String(message)) as { t?: string }).t;
        if (t === "hello") ws.send(JSON.stringify({ t: "welcome", v: LIVE_VERSION, member: "00000000-0000-4000-8000-000000000000", name: account.displayName, color: 0 }));
        if (t === "ping") ws.send(JSON.stringify({ t: "pong" }));
      });
    });
  }
  return context;
}

async function openPage(context: BrowserContext, path: string): Promise<Page> {
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  watched.push(page);
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return page;
}

async function open(size: Size, path: string, account: TestAccount, opts: { turnstilePolicy?: boolean; noLocks?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newContext(size, account, opts);
  return { context, page: await openPage(context, path) };
}

async function violations(page: Page): Promise<string[]> {
  if (page.isClosed()) return [];
  return page.evaluate(() => (globalThis as unknown as { __violations: string[] }).__violations);
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m3c-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) {
    // A link inside a sentence of the body is as tall as its line, as WCAG 2.5.8 allows for inline links.
    const inline = await page.locator(".hoard-editor a").allTextContents();
    const small = (await checkTargets(page)).filter((p) => !inline.some((text) => p.startsWith(`<a> "${text.trim().slice(0, 40)}"`)));
    assert.deepEqual(small, [], `${name} at ${size.width} px`);
  }
}

/** The ID of the session `account`'s cookie is, which every page request names (D-261202-34). */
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

/** A page route's POST as `account`, which must answer 200. */
async function pageRoute(account: TestAccount, path: string, body: unknown): Promise<void> {
  const res = await fetch(`${server.origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify(body),
  });
  if (res.status !== 200) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
}

/** The page's stored body and revision, read as the owner. */
async function stored(pageId: string): Promise<{ body: unknown; rev: number }> {
  const { rows } = await db.query<{ body: unknown; body_rev: number }>("select body, body_rev from pages where id = $1", [pageId]);
  assert.ok(rows[0]);
  return { body: rows[0].body, rev: rows[0].body_rev };
}

/**
 * Moves the cursor to the end of its line. On a Mac, Playwright sends End
 * as the system's scroll to the end of the document, which moves the
 * cursor only once the page cannot scroll any further, so a long page
 * kept the cursor where it was. Cmd+Right is the Mac's end of the line.
 */
async function lineEnd(keyboard: Keyboard): Promise<void> {
  await keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
}

/** The editor's own text box. */
function editorOf(page: Page) {
  return page.getByRole("textbox", { name: "Page text" });
}

/** The ring around what is picked or on (docs/design/ux-pass.md, section 6). */
const CREST = "rgb(247, 223, 0)";

function edgeOf(target: ReturnType<Page["getByRole"]>): Promise<string> {
  return target.evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { borderTopColor: string } }).getComputedStyle(el).borderTopColor);
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

/** The tab shown again, which makes the open page read itself again. */
async function shownAgain(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
}

/** Opens `path` in the app without a reload, as its links do, so what the tab holds in memory stays. */
async function goInApp(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, path);
}

/** Waits until the status reads Saved and nothing is due: a save waits a second after typing stops, so Saved holding past that means stored. */
async function saved(page: Page): Promise<void> {
  await sleep(50);
  await waitFor("Saved", async () => (await status(page)).startsWith("Saved"), 15_000);
}

type Dom = {
  DataTransfer: new () => { setData(type: string, data: string): void; items: { add(file: unknown): void } };
  File: new (parts: unknown[], name: string, opts: { type: string }) => unknown;
  ClipboardEvent: new (type: string, init: object) => unknown;
  DragEvent: new (type: string, init: object) => unknown;
};
type El = { dispatchEvent(e: unknown): boolean; getAttributeNames(): string[]; tagName: string; querySelectorAll(s: string): ArrayLike<El> };

/** A paste as the browser delivers one, with the clipboard's HTML, text or an image. */
async function paste(page: Page, data: { html?: string; text?: string; image?: boolean }): Promise<void> {
  await editorOf(page).evaluate((el, d) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer();
    if (d.html !== undefined) dt.setData("text/html", d.html);
    if (d.text !== undefined) dt.setData("text/plain", d.text);
    if (d.image) dt.items.add(new dom.File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
}

/** A copy or a cut as the browser delivers one, with what the editor put on the clipboard. */
async function clip(page: Page, kind: "copy" | "cut"): Promise<{ html: string; text: string }> {
  return editorOf(page).evaluate((el, k) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer() as unknown as { getData(type: string): string };
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent(k, { clipboardData: dt, bubbles: true, cancelable: true }));
    return { html: dt.getData("text/html"), text: dt.getData("text/plain") };
  }, kind);
}

/** A drop of HTML from outside the page onto the editor. */
async function drop(page: Page, html: string): Promise<void> {
  const box = await editorOf(page).boundingBox();
  assert.ok(box);
  await editorOf(page).evaluate(
    (el, d) => {
      const dom = globalThis as unknown as Dom;
      const dt = new dom.DataTransfer();
      dt.setData("text/html", d.html);
      dt.setData("text/plain", "dropped");
      (el as unknown as El).dispatchEvent(new dom.DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true, clientX: d.x, clientY: d.y }));
    },
    { html, x: box.x + 10, y: box.y + box.height - 8 },
  );
}

/** Every element and attribute the editor's DOM holds, as `tag[attribute]`. */
async function editorAttributes(page: Page): Promise<string[]> {
  return editorOf(page).evaluate((root) => {
    const r = root as unknown as El;
    const out: string[] = [];
    for (const el of [r, ...Array.from(r.querySelectorAll("*"))]) {
      out.push(el.tagName.toLowerCase());
      for (const attr of el.getAttributeNames()) out.push(`${el.tagName.toLowerCase()}[${attr}]`);
    }
    return [...new Set(out)].sort();
  });
}

/** The stored body in ProseMirror's own key order, once it passes the check, as text to search. */
async function storedJson(pageId: string): Promise<string> {
  const r = checkBody((await stored(pageId)).body);
  assert.ok(r.ok, "the stored body passes the check again");
  return JSON.stringify(r.doc);
}

/** Where the line with the cursor stands in the window. */
async function cursorLine(page: Page): Promise<{ top: number; bottom: number }> {
  return page.evaluate(() => {
    type Box = { top: number; bottom: number };
    const { anchorNode } = (globalThis as unknown as { getSelection(): { anchorNode: { getBoundingClientRect?(): Box; parentElement: { getBoundingClientRect(): Box } } } }).getSelection();
    const { top, bottom } = anchorNode.getBoundingClientRect?.() ?? anchorNode.parentElement.getBoundingClientRect();
    return { top, bottom };
  });
}

/** That a page met no policy violation and logged no error, before its context closes. */
/**
 * Makes this tab's device refuse to write a copy that holds unsaved edits,
 * as a full one does, so its holder cannot hand the page over (section
 * 5.6). Its claims on pages, which hold none, still write.
 */
async function refuseCopies(page: Page): Promise<void> {
  await page.evaluate(() => {
    const proto = (globalThis as unknown as { Storage: { prototype: Record<string, unknown> } }).Storage.prototype;
    const setItem = proto.setItem as (this: unknown, key: string, value: string) => void;
    proto.realSetItem = setItem;
    proto.setItem = function (this: unknown, key: string, value: string) {
      if (key.startsWith("hoard.draft.") && !value.includes('"edits":null')) throw new Error("This device is full.");
      setItem.call(this, key, value);
    };
  });
}

/** Undoes `refuseCopies()`. */
async function keepCopies(page: Page): Promise<void> {
  await page.evaluate(() => {
    const proto = (globalThis as unknown as { Storage: { prototype: Record<string, unknown> } }).Storage.prototype;
    proto.setItem = proto.realSetItem;
  });
}

async function clean(page: Page, watch?: ConsoleWatch): Promise<void> {
  assert.deepEqual(await violations(page), [], "no securitypolicyviolation");
  if (watch) assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
}

describe("writing a page", () => {
  test("a DM writes with the bar and /, which save as they type, Saving… then Saved, and the page reads them back after a reload", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "place", "Saltmere");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editorOf(page).waitFor();
      await page.getByText("Click any text to edit it. Type / for blocks").waitFor();
      const box = editorOf(page);
      await box.click();
      await page.keyboard.type("The docks smell of tar.");
      await waitFor("Saving…", async () => (await status(page)).startsWith("Saving"), 5_000);
      await saved(page);
      // Bold from the bar, then a heading from the / menu.
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await page.keyboard.type("Mira");
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await page.keyboard.type(" keeps the ledger.");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/head");
      await page.getByRole("listbox", { name: "Blocks" }).waitFor();
      await shots.take(page, "m3c-slash-menu-1280");
      await page.getByRole("listbox", { name: "Blocks" }).getByRole("option", { name: "Heading 2" }).waitFor();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Who's here");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/zzz");
      await page.getByText("No block matches.").waitFor();
      await page.keyboard.press("Escape");
      for (let i = 0; i < 4; i++) await page.keyboard.press("Backspace");
      // Lists, a checklist, a quote, a table with its menu, and a divider from the bar.
      await page.getByRole("button", { name: "Bulleted list" }).click();
      await page.keyboard.type("one");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Checklist" }).click();
      await page.keyboard.type("buy rope");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Quote" }).click();
      await page.keyboard.type("A quote");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Table", exact: true }).click();
      await page.getByRole("group", { name: "Table" }).waitFor();
      await page.keyboard.type("Name");
      await page.getByRole("button", { name: "Add row below" }).click();
      await page.getByRole("button", { name: "Add column right" }).click();
      await shots.take(page, "m3c-table-menu-1280");
      await page.getByRole("button", { name: "Add text" }).click();
      await page.keyboard.type("After the table.");
      await page.getByRole("button", { name: "Divider" }).click();
      await saved(page);
      const body = (await stored(made.id)).body;
      const r = checkBody(body);
      assert.ok(r.ok, "the stored body passes the check again");
      // In ProseMirror's own key order, since jsonb orders keys its way.
      const json = JSON.stringify(r.doc);
      for (const piece of ['"text":"The docks smell of tar."', '"marks":[{"type":"bold"}],"text":"Mira"', '"level":2', '"bulletList"', '"taskList"', '"blockquote"', '"table"', '"horizontalRule"', "After the table.", '"text":"Name"']) assert.ok(json.includes(piece), piece);
      assert.equal(json.match(/"tableRow"/g)?.length, 4, "a row added below");
      assert.equal(json.match(/"tableHeader"/g)?.length, 4, "a column added right");
      // Undo takes back the divider, redo brings it again.
      const rev = (await stored(made.id)).rev;
      await page.keyboard.press("ControlOrMeta+z");
      await waitFor("undo saved", async () => !JSON.stringify((await stored(made.id)).body).includes("horizontalRule"));
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await waitFor("redo saved", async () => JSON.stringify((await stored(made.id)).body).includes("horizontalRule"));
      await saved(page);
      assert.equal((await stored(made.id)).rev, rev + 2, "one save for each");
      // Ctrl+Y redoes too.
      await page.keyboard.press("ControlOrMeta+z");
      await waitFor("undo saved", async () => !JSON.stringify((await stored(made.id)).body).includes("horizontalRule"));
      await page.keyboard.press("ControlOrMeta+y");
      await waitFor("Ctrl+Y saved", async () => JSON.stringify((await stored(made.id)).body).includes("horizontalRule"));
      // Copy puts the selection on the clipboard, Hoard's own copy pastes back with its bold, and cut takes it out again.
      await editorOf(page).locator("strong", { hasText: "Mira" }).dblclick();
      // ProseMirror reads the browser's selection when it changes, a moment after the double click.
      await sleep(200);
      const copied = await clip(page, "copy");
      assert.match(copied.html, /<strong>Mira<\/strong>/);
      assert.equal(copied.text, "Mira");
      await lineEnd(page.keyboard);
      await paste(page, copied);
      await waitFor("the copy pasted", async () => (await editorOf(page).locator("strong", { hasText: "Mira" }).count()) === 2);
      await editorOf(page).locator("strong", { hasText: "Mira" }).nth(1).dblclick();
      await sleep(200);
      const cut = await clip(page, "cut");
      assert.match(cut.html, /<strong>Mira<\/strong>/);
      await waitFor("the cut taken out", async () => (await editorOf(page).locator("strong", { hasText: "Mira" }).count()) === 1);
      await saved(page);
      const before = await stored(made.id);
      await page.reload();
      await editorOf(page).getByText("The docks smell of tar.").waitFor();
      await editorOf(page).locator("strong", { hasText: "Mira" }).waitFor();
      await editorOf(page).locator("h2", { hasText: "Who's here" }).waitFor();
      await saved(page);
      await sleep(1_500);
      assert.equal((await stored(made.id)).rev, before.rev, "opening a page changes nothing");
      assert.equal(await status(page), "Saved");
      await clean(page);
    } finally {
      await done(context);
    }
  });
});

/** A body holding every node and mark, for the narrow screens and the read-only states. */
const EVERY_NODE = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Saltmere of the Drowned Bells" }] },
    { type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "text", marks: [{ type: "bold" }], text: "Mira" }, { type: "text", text: " at the " }, { type: "text", marks: [{ type: "italic" }, { type: "link", attrs: { href: "https://example.com/docks" } }], text: "docks" }, { type: "hardBreak" }, { type: "text", text: "then leave by the long road that winds past the lighthouse." }] },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Who's here" }] },
    { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }, { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "nested" }] }] }] }] }] },
    { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "three" }] }] }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "done" }] }] }, { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "to do" }] }] }] },
    { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "A quote" }] }] },
    { type: "horizontalRule" },
    { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Ledger" }] },
    {
      type: "table",
      content: [
        { type: "tableRow", content: ["Name", "Role", "Owes"].map((t) => ({ type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] })) },
        { type: "tableRow", content: ["Mira Vell", "Harbormaster", "12 gp"].map((t) => ({ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] })) },
      ],
    },
    { type: "paragraph", content: [{ type: "text", text: "The end." }] },
  ],
};

/** Writes a body straight into a page, as the owner, as if saved earlier. */
async function seedBody(pageId: string, body: unknown): Promise<void> {
  await db.query("update pages set body = $2, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null, text_bytes = hoard_page_bytes(id) where id = $1", [pageId, JSON.stringify(body)]);
  await db.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [pageId]);
}

describe("paste", () => {
  test("a Docs and a Word paste keep headings, lists, a table, links and bold and italic, inline-styled ones included, Markdown and plain text paste as they should, and an image or too much is refused with words", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Pasted");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editorOf(page).waitFor();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      // Google Docs wraps the whole paste in a b of normal weight and styles each run inline.
      await paste(page, {
        html: '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><h1 dir="ltr"><span style="font-size:20pt;">Docs title</span></h1><p dir="ltr"><span style="font-weight:700;">Docs bold</span><span style="font-weight:400;"> and </span><span style="font-style:italic;font-weight:400;">Docs italic</span></p><h4 dir="ltr"><span>Docs deep heading</span></h4><ul><li dir="ltr"><p dir="ltr"><span>Docs item</span></p></li></ul><table><tbody><tr><td><p><span>cell a</span></p></td><td><p><span>cell b</span></p></td></tr></tbody></table><p dir="ltr"><a href="https://example.com/docs" style="text-decoration:none;"><span style="color:#1155cc;">Docs link</span></a></p></b>',
        text: "Docs title",
      });
      await editorOf(page).getByText("Docs deep heading").waitFor();
      // Word sends a style sheet and classes, and bold and italic as both tags and inline styles.
      await paste(page, {
        html: "<html xmlns:o=\"urn:schemas-microsoft-com:office:office\"><head><style>p.MsoNormal{margin:0;font-family:Calibri}</style></head><body><!--StartFragment--><p class=MsoNormal><b>Word bold</b> <i>Word italic</i> <span style='font-weight:bold'>Word styled bold</span> <span style='font-style:italic'>Word styled italic</span></p><h5>Word heading</h5><ol start=4><li class=MsoListParagraph>Word item</li></ol><!--EndFragment--></body></html>",
        text: "Word bold",
      });
      await editorOf(page).getByText("Word heading").waitFor();
      // Text without HTML is read as Markdown.
      await paste(page, { text: "## Markdown heading\n\n- [ ] Markdown task\n- [x] Markdown done\n\n**Markdown bold** and [a link](https://example.com/md) and [bad](javascript:alert(1))" });
      await editorOf(page).getByText("Markdown heading").waitFor();
      // Ctrl+Shift+V pastes text alone, as typed.
      await page.keyboard.down("Shift");
      await paste(page, { html: "<p><b>plain html</b></p>", text: "**Plain stays starred**" });
      await page.keyboard.up("Shift");
      await editorOf(page).getByText("**Plain stays starred**").waitFor();
      await saved(page);
      const json = await storedJson(made.id);
      for (const piece of [
        '"level":1},"content":[{"type":"text","text":"Docs title"}]',
        '"marks":[{"type":"bold"}],"text":"Docs bold"',
        '"marks":[{"type":"italic"}],"text":"Docs italic"',
        '"level":3},"content":[{"type":"text","text":"Docs deep heading"}]',
        '"text":"Docs item"',
        '"text":"cell b"',
        '"href":"https://example.com/docs"',
        '"marks":[{"type":"bold"}],"text":"Word bold"',
        '"marks":[{"type":"italic"}],"text":"Word italic"',
        '"marks":[{"type":"bold"}],"text":"Word styled bold"',
        '"marks":[{"type":"italic"}],"text":"Word styled italic"',
        '"level":3},"content":[{"type":"text","text":"Word heading"}]',
        '"start":4',
        '"level":2},"content":[{"type":"text","text":"Markdown heading"}]',
        '{"type":"taskItem","attrs":{"checked":false},"content":[{"type":"paragraph","content":[{"type":"text","text":"Markdown task"}]}]}',
        '"marks":[{"type":"bold"}],"text":"Markdown bold"',
        '"href":"https://example.com/md"',
        "[bad](javascript:alert(1))",
        // Plain text joins the line at the cursor, stars and all.
        '[bad](javascript:alert(1))**Plain stays starred**"}',
      ]) {
        assert.ok(json.includes(piece), piece);
      }
      assert.equal(json.includes('"text":"Docs title","marks":[{"type":"bold"}]'), false, "Docs' outer b of normal weight bolds nothing");
      assert.equal(json.includes("plain html"), false);
      assert.equal(json.includes("Calibri"), false);
      await shots.take(page, "m3c-pasted-1280");

      const rev = (await stored(made.id)).rev;
      // A file that is no picture goes up and the server refuses it, and a picture at an address that is not https: is
      // dropped with words. e2e/images.e2e.ts tests pictures, those fetched by their address among them.
      await paste(page, { image: true });
      await page.getByText("That file type isn't supported. Use a JPEG, PNG, WebP or GIF image.").waitFor();
      await paste(page, { html: '<p>Kept text <img src="http://example.com/a.png"></p>', text: "Kept text" });
      await editorOf(page).getByText("Kept text").waitFor();
      await page.getByText("Some pasted images couldn't be added. Upload them instead.").waitFor();
      await saved(page);
      await paste(page, { text: "x".repeat(300_000) });
      await page.getByText("That's too much to paste into one page.").waitFor();
      await paste(page, { html: `<table>${"<tr><td>r</td></tr>".repeat(101)}</table>`, text: "rows" });
      await page.getByText("That's too much to paste into one page.").waitFor();
      await sleep(1_500);
      assert.equal((await stored(made.id)).rev, rev + 1, "only the paste with text saved");
      assert.equal((await storedJson(made.id)).includes("xxxxxxxxxx"), false);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("nested Markdown emphasis, a tag named constructor, hostile slice data and a table whose row span carries past 20 columns land only as a body the check takes, or not at all with words, a throw while reading pastes nothing, and careless spans are mended (M3C-ASTRA-04 to 07, M3C-OPUS-13)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Shapes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      // The same emphasis nested gives each text one mark of a type.
      await paste(page, { text: "**a *b **c** d* e**" });
      await editorOf(page).getByText("d e", { exact: false }).waitFor();
      await page.keyboard.press("Enter");
      await paste(page, { text: "**See [**Mira**](https://example.com/m)**" });
      await editorOf(page).getByText("Mira").waitFor();
      await page.keyboard.press("Enter");
      // A tag named as an object's property is dropped like any other off the list, its text kept.
      await paste(page, { html: "<p>Before ctor</p><constructor>Ctor text</constructor>", text: "Ctor text" });
      await editorOf(page).getByText("Ctor text").waitFor();
      await page.keyboard.press("Enter");
      // Slice data ProseMirror cannot read, or that nests past the body's bounds, goes, and the paste reads as any HTML.
      await paste(page, { html: '<p data-pm-slice="0 0 null">Null slice</p>', text: "Null slice" });
      await editorOf(page).getByText("Null slice").waitFor();
      await page.keyboard.press("Enter");
      const deep = JSON.stringify(Array.from({ length: 25 }, () => ["blockquote", null]).flat()).replace(/"/g, "&quot;");
      await paste(page, { html: `<p data-pm-slice="0 0 ${deep}">Deep slice</p>`, text: "Deep slice" });
      await editorOf(page).getByText("Deep slice").waitFor();
      await saved(page);
      const json = await storedJson(made.id);
      assert.ok(json.includes('{"type":"text","marks":[{"type":"bold"},{"type":"italic"}],"text":"b c d"}'), json);
      assert.equal(/"marks":\[[^\]]*"bold"[^\]]*"bold"/.test(json), false, "no text holds two bold marks");
      assert.ok(json.includes('"href":"https://example.com/m"'));
      assert.equal(json.includes("blockquote"), false, "the hostile context built nothing");
      // A row span carrying 20 columns into a row of 20 more is refused whole, with the paste's words.
      const rev = (await stored(made.id)).rev;
      await paste(page, { html: '<table><tr><td colspan="20" rowspan="2">wide</td></tr><tr><td colspan="20">wider</td></tr></table>', text: "wide" });
      await page.getByText("That's too much to paste into one page.").waitFor();
      assert.equal(await editorOf(page).getByText("wider").count(), 0);
      await sleep(1_500);
      assert.equal((await stored(made.id)).rev, rev, "nothing more saved");
      assert.equal(await status(page), "Saved");
      // A throw while the clipboard is read, put into the allowlist by the test, pastes nothing, with the paste's words,
      // and stops the browser's own paste, which would take the clipboard's HTML as it is (M3C-ASTRA-05).
      const prevented = await editorOf(page).evaluate((el) => {
        const dom = globalThis as unknown as Dom;
        const get = Map.prototype.get;
        Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
          if (key === "x-throw") throw new Error("A throw the test put in the allowlist");
          return get.call(this, key);
        };
        try {
          const dt = new dom.DataTransfer();
          dt.setData("text/html", "<p>Before</p><x-throw>Thrown</x-throw>");
          dt.setData("text/plain", "Thrown");
          return !(el as unknown as El).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        } finally {
          Map.prototype.get = get;
        }
      });
      assert.equal(prevented, true, "the browser's own paste is stopped");
      await page.getByText("That's too much to paste into one page.").waitFor();
      assert.equal(await editorOf(page).getByText("Thrown").count(), 0);
      // A table whose spans run past its last row or overlap is mended as prosemirror-tables mends it, not refused (M3C-OPUS-13).
      await paste(page, { html: '<table><tr><td rowspan="3">Overlong</td><td>b</td></tr></table>', text: "Overlong" });
      await editorOf(page).getByText("Overlong").waitFor();
      // Out of the table first, so the next paste is a table of its own rather than cells pasted into this one.
      await page.getByRole("button", { name: "Add text" }).click();
      await paste(page, { html: '<table><tr><td>a</td><td rowspan="2">Spans down</td></tr><tr><td colspan="2">Overlaps</td></tr></table>', text: "Overlaps" });
      await editorOf(page).getByText("Overlaps").waitFor();
      assert.equal(await page.getByText("That's too much to paste into one page.").count(), 0);
      await saved(page);
      const mended = await storedJson(made.id);
      assert.ok(mended.includes("Overlong") && mended.includes("Spans down") && mended.includes("Overlaps"), mended.slice(-600));
      assert.equal((await stored(made.id)).rev, rev + 1);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  for (const turnstilePolicy of [false, true]) {
    test(`hostile clipboard HTML runs no script, sends no request and renders no attribute, and a drop of it neither${turnstilePolicy ? ", under Turnstile's policy" : ""}`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Hostile");
      const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm, { turnstilePolicy });
      const outside: string[] = [];
      page.on("request", (req) => {
        if (!req.url().startsWith(server.origin) && !req.url().startsWith("data:")) outside.push(req.url());
      });
      try {
        if (turnstilePolicy) assert.match((await page.evaluate((url) => fetch(url).then((r) => r.headers.get("content-security-policy")), page.url())) ?? "", /trusted-types hoard-turnstile ProseMirrorClipboard/);
        await editorOf(page).waitFor();
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await editorOf(page).click();
        const hostile =
          '<img src="https://evil.example/x.png" onerror="window.__pwned=1"><script>window.__pwned=2</script>' +
          '<p onclick="window.__pwned=3" style="color:red;background:url(https://evil.example/bg.png)" class="evil" data-x="1" id="planted">Hello ' +
          '<a href="javascript:window.__pwned=4">js link</a> <a href="https://example.com/" target="_self" rel="opener" class="x" title="t" onmouseover="window.__pwned=6">safe link</a> <a href="http://example.com/">http link</a> <a href="data:text/html,<script>parent.__pwned=7</script>">data link</a></p>' +
          '<iframe src="https://evil.example/frame" srcdoc="<script>parent.__pwned=8</script>"></iframe><svg onload="window.__pwned=5"><circle r="1"/></svg>' +
          '<style>body{display:none} p{background:url(https://evil.example/css.png)}</style><link rel="stylesheet" href="https://evil.example/s.css"><object data="https://evil.example/o"></object>' +
          '<form action="https://evil.example/f"><input name="q" autofocus onfocus="window.__pwned=9"></form><video src="https://evil.example/v.mp4" autoplay></video><base href="https://evil.example/">';
        await paste(page, { html: hostile, text: "Hello" });
        await editorOf(page).getByText("safe link").waitFor();
        await drop(page, hostile.replace("Hello", "Dropped"));
        await page.getByRole("button", { name: "Undo" }).waitFor();
        await sleep(1_000);
        assert.equal(await page.evaluate(() => (globalThis as unknown as { __pwned?: number }).__pwned), undefined, "no script ran");
        assert.deepEqual(outside, [], "no request left the page");
        const attributes = await editorAttributes(page);
        const allowed = new Set(["a", "a[href]", "a[rel]", "a[target]", "br", "div", "div[aria-label]", "div[aria-multiline]", "div[class]", "div[contenteditable]", "div[role]", "div[spellcheck]", "div[tabindex]", "div[translate]", "em", "p", "strong", "img", "img[class]", "img[alt]", "span"]);
        assert.deepEqual(
          attributes.filter((a) => !allowed.has(a)),
          [],
        );
        const links = await editorOf(page).locator("a").evaluateAll((els) => els.map((a) => [(a as unknown as { getAttribute(n: string): string | null }).getAttribute("href"), (a as unknown as { getAttribute(n: string): string | null }).getAttribute("target"), (a as unknown as { getAttribute(n: string): string | null }).getAttribute("rel")]));
        assert.deepEqual(new Set(links.map((l) => JSON.stringify(l))), new Set([JSON.stringify(["https://example.com/", "_blank", "noopener noreferrer"])]));
        await saved(page);
        const json = await storedJson(made.id);
        for (const bad of ["javascript", "evil", "onclick", "onerror", "style", "class", "http:", "data:", "target", "rel"]) assert.equal(json.includes(bad), false, bad);
        await clean(page);
      } finally {
        await done(context);
      }
    });
  }
});

describe("outside links", () => {
  test("typed https:// and mailto: addresses become links and readme.md and example.com stay text, the link field refuses what may not open, and a link shows its address with Open, Edit and Remove", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Links");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editorOf(page).waitFor();
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      // A phone gives the hint its room only while there is nothing to read.
      const hint = page.getByText(/any text to edit it/);
      assert.equal(await hint.count(), 1);
      await editorOf(page).tap();
      await page.keyboard.type("See https://Example.com/Map and mailto:mira@example.com then readme.md and example.com and http://old.example ok ");
      await saved(page);
      assert.equal(await hint.count(), 0);
      let json = await storedJson(made.id);
      assert.ok(json.includes('"href":"https://example.com/Map"'), "stored in the URL parser's form");
      assert.ok(json.includes('"href":"mailto:mira@example.com"'));
      for (const plain of ["readme.md", "example.com and", "http://old.example"]) assert.ok(json.includes(plain), plain);
      assert.equal((json.match(/"link"/g) ?? []).length, 2, "two links and no more");
      // The link field: select the last word, make it a link.
      await page.keyboard.press("Backspace");
      for (let i = 0; i < 2; i++) await page.keyboard.press("Shift+ArrowLeft");
      const link = page.getByRole("button", { name: "Link", exact: true });
      assert.equal(await link.getAttribute("aria-expanded"), "false");
      await link.tap();
      assert.equal(await link.getAttribute("aria-expanded"), "true");
      assert.notEqual(await edgeOf(link), CREST, "open is not on, so it never wears that ring");
      const field = page.getByRole("combobox", { name: "Address or page" });
      await field.fill("http://insecure.example");
      await page.getByRole("button", { name: "Save link" }).tap();
      await page.getByText("Use an address that starts with https:// or mailto:.").waitFor();
      await layoutOk(page, PHONE, "link-refused");
      await field.fill(`https://example.com/${"a".repeat(2_000)}`);
      await page.getByRole("button", { name: "Save link" }).tap();
      await page.getByText("Use an address of at most 2,000 characters.").waitFor();
      await field.fill("https://example.com/ok");
      await page.getByRole("button", { name: "Save link" }).tap();
      await editorOf(page).locator('a[href="https://example.com/ok"]').waitFor();
      // A tap on a link shows its address with Open, Edit and Remove link.
      await editorOf(page).locator('a[href="https://example.com/Map"]').tap();
      await page.getByText("https://example.com/Map", { exact: true }).waitFor();
      const opens = page.getByRole("link", { name: "Open", exact: true });
      assert.deepEqual([await opens.getAttribute("href"), await opens.getAttribute("target"), await opens.getAttribute("rel")], ["https://example.com/Map", "_blank", "noopener noreferrer"]);
      await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await layoutOk(page, PHONE, "link-row");
      const off = page.getByRole("button", { name: "Remove link", exact: true });
      /** The row as it is drawn: whether **Remove link** stands level with **Open**, and the address, whole in the page, by its height in lines. */
      const drawnRow = async (href: string) => {
        const address = page.getByText(href, { exact: true });
        const [at, open, remove] = [await address.boundingBox(), await opens.boundingBox(), await off.boundingBox()];
        const line = await address.evaluate((el) => Number.parseFloat((globalThis as unknown as { getComputedStyle(el: unknown): { lineHeight: string } }).getComputedStyle(el).lineHeight));
        return { level: remove!.y === open!.y, beside: at!.x + at!.width <= open!.x && at!.width >= 120, lines: Math.round(at!.height / line) };
      };
      assert.deepEqual(await drawnRow("https://example.com/Map"), { level: true, beside: true, lines: 1 });
      assert.equal(await off.locator("svg").count(), 0, "no bin, since the page and the words stay");
      await off.tap();
      await saved(page);
      json = await storedJson(made.id);
      assert.equal(json.includes('"href":"https://example.com/Map"'), false, "removed, its words kept as text");
      assert.ok(json.includes("See https://Example.com/Map and "));
      // What follows the site of an address as long as one may be ends on its third line, here under the site's own.
      const long = `https://example.com/${"tide-tables-".repeat(160)}`;
      await editorOf(page).locator('a[href="https://example.com/ok"]').tap();
      await page.getByRole("button", { name: "Edit", exact: true }).tap();
      await field.fill(long);
      await page.getByRole("button", { name: "Save link" }).tap();
      await editorOf(page).locator(`a[href="${long}"]`).tap();
      await page.getByText(long, { exact: true }).waitFor();
      assert.deepEqual(await drawnRow(long), { level: true, beside: true, lines: 4 });
      await layoutOk(page, PHONE, "link-row-long");
      await saved(page);
      json = await storedJson(made.id);
      assert.ok(json.includes(`"href":"${long}"`));
      const rendered = await editorOf(page).locator("a").first().evaluate((a) => [(a as unknown as { getAttribute(n: string): string | null }).getAttribute("target"), (a as unknown as { getAttribute(n: string): string | null }).getAttribute("rel")]);
      assert.deepEqual(rendered, ["_blank", "noopener noreferrer"]);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("a link's row shows the end of the longest site's name, and cuts only what follows it", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Links");
    const site = `${"accounts.example.com.".repeat(9)}owner.example`;
    const links = { "a long site": `https://${site}/sign-in`, "a long path": `https://${site}/${"tide-tables-".repeat(60)}`, "a name before the site": "https://accounts.example.com@owner.example/" };
    await seedBody(made.id, { type: "doc", content: Object.entries(links).map(([text, href]) => ({ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "text", marks: [{ type: "link", attrs: { href } }], text }, { type: "text", text: "." }] })) });
    for (const size of [PHONE, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        for (const [text, href] of Object.entries(links)) {
          const link = editorOf(page).getByText(text, { exact: true });
          await (size.phone ? link.tap() : link.click());
          const address = page.getByRole("toolbar", { name: "Formatting" }).getByText(href, { exact: true });
          await address.waitFor();
          await sleep(300);
          await shots.take(page, `link-row-${text.replaceAll(" ", "-")}-${size.width}`, { fullPage: false });
          const seen = await address.evaluate((el) => {
            type Rect = { left: number; right: number; top: number; bottom: number };
            type Node = { nodeType: number; textContent: string; childNodes: ArrayLike<Node>; contains(n: unknown): boolean; clientHeight: number; scrollHeight: number; getBoundingClientRect(): Rect };
            const { document, getComputedStyle } = globalThis as unknown as { document: { createRange(): { setStart(n: Node, at: number): void; setEnd(n: Node, at: number): void; getClientRects(): ArrayLike<Rect> }; elementFromPoint(x: number, y: number): Node | null }; getComputedStyle(n: Node): { webkitLineClamp: string } };
            const all = (n: Node): Node[] => [n, ...Array.from(n.childNodes).flatMap(all)];
            const nodes = all(el as unknown as Node);
            const words = nodes.find((n) => n.nodeType === 3 && n.textContent.endsWith("owner.example"))!;
            const range = document.createRange();
            range.setStart(words, words.textContent.length - "owner.example".length);
            range.setEnd(words, words.textContent.length);
            const cut = nodes.find((n) => n.nodeType === 1 && getComputedStyle(n).webkitLineClamp === "3")!;
            return {
              // The letters of the site's end lie on top where they are drawn, in the window and under nothing.
              end: Array.from(range.getClientRects()).every((r) => document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)?.contains(words) === true),
              cut: cut.scrollHeight > cut.clientHeight + 1,
            };
          });
          assert.deepEqual(seen, { end: true, cut: text === "a long path" }, `${text} at ${size.width} px`);
        }
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });

  test("a link that gets another address or is removed keeps its words when the next letter is typed", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Links");
    const target = await newPage(dm, campaign.id, "place", "Saltmere");
    await seedBody(made.id, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "text", marks: [{ type: "link", attrs: { href: "https://example.com/map" } }], text: "the old map" }, { type: "text", text: " first." }] }] });
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      const text = editorOf(page);
      const link = text.locator("a");
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const press = (name: string) => page.getByRole("button", { name, exact: true }).tap();
      const field = page.getByRole("combobox", { name: "Address or page" });
      const chosen = () => page.evaluate(() => String((globalThis as unknown as { getSelection(): object }).getSelection()));
      await link.tap();
      await press("Edit");
      await field.fill("https://example.com/chart");
      await press("Save link");
      await text.locator('a[href="https://example.com/chart"]').waitFor();
      assert.equal(await chosen(), "", "after another address");
      // From an address to a page and back, which take different ways.
      await press("Edit");
      await field.fill("Saltmere");
      await page.getByRole("option", { name: /^Saltmere/ }).tap();
      await text.locator(`a[data-hoard-page="${target.id}"]`).waitFor();
      assert.equal(await chosen(), "", "after a page in place of the address");
      await press("Edit");
      await field.fill("https://example.com/coast");
      await press("Save link");
      await text.locator('a[href="https://example.com/coast"]').waitFor();
      assert.equal(await chosen(), "", "after an address in place of the page");
      await press("Remove link");
      await link.waitFor({ state: "detached" });
      assert.equal(await chosen(), "", "after Remove link");
      await page.keyboard.type("zz");
      assert.equal((await text.innerText()).trim().replace("zz", ""), "See the old map first.");
      await clean(page);
    } finally {
      await done(context);
    }
  });
});

describe("read only", () => {
  test("a page in the trash, an archived campaign's page, a Viewer's page and a browser without Web Locks render read only, without the bar, the hint row or /", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const trashed = await newPage(dm, campaign.id, "lore", "Trashed");
    await seedBody(trashed.id, EVERY_NODE);
    await db.query("update pages set trashed_at = now() where id = $1", [trashed.id]);
    const own = await newPage(player, campaign.id, "character", "Corin's notes");
    await seedBody(own.id, EVERY_NODE);
    await db.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email]);
    const open1 = await newPage(dm, campaign.id, "lore", "Open");
    await seedBody(open1.id, EVERY_NODE);
    const cases: Array<[string, TestAccount, string, { noLocks?: boolean }]> = [
      ["trash", dm, trashed.id, {}],
      ["viewer", player, own.id, {}],
      ["no-locks", dm, open1.id, { noLocks: true }],
    ];
    for (const [name, who, pageId, opts] of cases) {
      const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${pageId}`, who, opts);
      try {
        await editorOf(page).getByText("The end.").waitFor();
        if (name === "no-locks") await page.getByText("This browser can't edit pages. Open this page in a current Chrome, Edge, Firefox or Safari to edit it.").waitFor();
        assert.equal(await editorOf(page).getAttribute("contenteditable"), "false", name);
        assert.equal(await page.getByRole("toolbar", { name: "Formatting" }).count(), 0, name);
        assert.equal(await page.getByRole("button", { name: "Add text" }).count(), 0, name);
        await editorOf(page).tap();
        await page.keyboard.type("/");
        assert.equal(await page.getByRole("listbox", { name: "Blocks" }).count(), 0, name);
        // A phone's bar comes with the cursor, so a tap on the text has to bring none.
        assert.equal(await page.getByRole("toolbar", { name: "Formatting" }).count(), 0, name);
        await layoutOk(page, PHONE, `read-only-${name}`);
        await clean(page);
      } finally {
        await done(context);
      }
    }
    await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${open1.id}`, dm);
    try {
      await editorOf(page).getByText("The end.").waitFor();
      assert.equal(await editorOf(page).getAttribute("contenteditable"), "false");
      assert.equal(await page.getByRole("toolbar", { name: "Formatting" }).count(), 0);
      await clean(page);
    } finally {
      await done(context);
    }
  });
});

describe("one person at a time", () => {
  test("two tabs pass the lock with Edit here, the holder's newest typing handed over in the copy on the device, and a holder that cannot keep it or answer loses it to Discard and edit here", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Two tabs");
    const context = await newContext(LAPTOP, dm);
    try {
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByRole("button", { name: "Bold", exact: true }).waitFor();
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByText("This page is open for editing in another tab.").waitFor();
      assert.equal(await editorOf(second).getAttribute("contenteditable"), "false");
      await shots.take(second, "m3c-other-tab-1280");
      // The holder types, and Edit here comes before its save would: the holder puts its typing in the copy and lets go,
      // and the second tab sends it.
      await editorOf(first).click();
      await first.keyboard.type("Written in the first tab.");
      await second.getByRole("button", { name: "Edit here" }).click();
      await first.getByText("Editing moved to another tab.").waitFor();
      await second.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(second).getByText("Written in the first tab.").waitFor();
      await waitFor("stored from the second tab", async () => (await storedJson(made.id)).includes("Written in the first tab.") || null);
      assert.equal(await editorOf(first).getAttribute("contenteditable"), "false");
      await saved(second);
      // The second tab writes, and its device refuses the copy: it cannot hand its typing over, so it keeps the page, and
      // the first may take it.
      await refuseCopies(second);
      await editorOf(second).click();
      await lineEnd(second.keyboard);
      await second.route("**/body", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
      await second.keyboard.type(" Lost in the second.");
      await first.getByRole("button", { name: "Edit here" }).click();
      await first.getByText("The other tab couldn't keep its newest changes on this device.").waitFor();
      await second.getByRole("button", { name: "Bold", exact: true }).waitFor();
      assert.equal(await editorOf(second).getAttribute("contenteditable"), "true", "the holder keeps the page");
      await first.getByRole("button", { name: "Discard and edit here" }).click();
      await first.getByText("Edit here and lose the other tab's newest changes?").waitFor();
      await shots.take(first, "m3c-discard-step-1280");
      await first.getByRole("button", { name: "Edit here anyway" }).click();
      await first.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await second.getByText("Editing moved to another tab. Your newest changes here weren't kept.").waitFor();
      assert.equal(await editorOf(second).getAttribute("contenteditable"), "false");
      assert.equal(await editorOf(first).getByText("Lost in the second.").count(), 0);
      await second.unrouteAll({ behavior: "wait" });
      await keepCopies(second);
      // The first tab writes, then freezes for 5 seconds, as a busy tab cannot answer: after 2 the second offers to take the page.
      await editorOf(first).click();
      await lineEnd(first.keyboard);
      await first.keyboard.type(" Back in the first.");
      await saved(first);
      const frozen = first.evaluate(() => {
        const until = Date.now() + 5_000;
        while (Date.now() < until);
      });
      const before = Date.now();
      await second.getByRole("button", { name: "Edit here" }).click();
      await second.getByText("The other tab couldn't keep its newest changes on this device.").waitFor();
      assert.ok(Date.now() - before >= 1_900, "it waited 2 seconds for an answer");
      await second.getByRole("button", { name: "Discard and edit here" }).click();
      await second.getByRole("button", { name: "Edit here anyway" }).click();
      await second.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(second).getByText("Back in the first.").waitFor();
      await frozen;
      await first.getByText("Editing moved to another tab. Your newest changes here weren't kept.").waitFor();
      await clean(first);
      await clean(second);
    } finally {
      await done(context);
    }
  });

  test("a tab whose page another tab takes with Discard and edit here sends none of the body saves it still had queued (M3C-ASTRA-02)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Taken over");
    const context = await newContext(LAPTOP, dm);
    try {
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByRole("button", { name: "Bold", exact: true }).waitFor();
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByText("This page is open for editing in another tab.").waitFor();
      // In the first tab a title write is held, so the body save that follows waits behind it in the page's queue.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await first.route("**/properties", async (route) => {
        await held;
        await route.continue();
      });
      const bodies: string[] = [];
      first.on("request", (req) => {
        if (req.url().endsWith("/body")) bodies.push(req.postData() ?? "");
      });
      const title = first.getByRole("textbox", { name: "Title" });
      await title.fill("Held title");
      await title.press("Enter");
      // Its device refuses the copy too, so it cannot hand the page over, and the second tab takes it.
      await refuseCopies(first);
      await editorOf(first).click();
      await first.keyboard.type("Queued body.");
      await sleep(1_500);
      await second.getByRole("button", { name: "Edit here" }).click();
      await second.getByText("The other tab couldn't keep its newest changes on this device.").waitFor({ timeout: 20_000 });
      await second.getByRole("button", { name: "Discard and edit here" }).click();
      await second.getByRole("button", { name: "Edit here anyway" }).click();
      await second.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await first.getByText("Editing moved to another tab. Your newest changes here weren't kept.").waitFor();
      release();
      await first.unrouteAll({ behavior: "wait" });
      await waitFor("the held title", async () => (await db.query<{ title: string }>("select title from pages where id = $1", [made.id])).rows[0]?.title === "Held title");
      await sleep(1_500);
      assert.deepEqual(bodies, [], "the first tab sent none of its queued body saves");
      assert.equal((await storedJson(made.id)).includes("Queued body."), false);
      await clean(first);
      await clean(second);
    } finally {
      await done(context);
    }
  });

  test("a holder that answers Edit here, then freezes, loses the page to Discard and edit here once the asking tab's own 12 seconds run out (M3C-ASTRA-03)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Frozen holder");
    const context = await newContext(LAPTOP, dm);
    try {
      const first = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await first.getByRole("button", { name: "Bold", exact: true }).waitFor();
      const second = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await second.getByText("This page is open for editing in another tab.").waitFor();
      // The holder's save never lands, and it freezes for 16 seconds right after it answers, before it can write its
      // copy and let go, so neither the copy nor its own 10-second bound can end the wait. The holder asks for
      // hoard.storage for its copy write in the same task as its answer, and either can reach it first, so the page
      // holds hoard.storage itself until the freeze ends: the copy write always waits behind the freeze.
      await first.route("**/body", () => undefined);
      await editorOf(first).click();
      await first.keyboard.type("Never finished.");
      const account = await first.evaluate(() => fetch("/api/account").then((r) => r.json() as Promise<{ account: { id: string } }>).then((a) => a.account.id));
      await first.evaluate(async (name) => {
        const w = globalThis as unknown as { navigator: { locks: { request(name: string, run: () => Promise<void>): Promise<void> } } };
        let release = () => {};
        await new Promise<void>((held) => {
          void w.navigator.locks.request("hoard.storage", () => {
            held();
            return new Promise<void>((resolve) => (release = resolve));
          });
        });
        const channel = new BroadcastChannel(name);
        channel.onmessage = (event) => {
          if ((event.data as { kind?: string } | null)?.kind !== "ack") return;
          const until = Date.now() + 16_000;
          while (Date.now() < until);
          release();
        };
      }, `hoard.page.${account}.${made.id}`);
      const before = Date.now();
      await second.getByRole("button", { name: "Edit here" }).click();
      await second.getByText("The other tab couldn't keep its newest changes on this device.").waitFor({ timeout: 25_000 });
      const waited = Date.now() - before;
      assert.ok(waited >= 11_500 && waited < 15_500, `it gave up after its own 12 seconds, while the holder was still frozen, not after ${waited} ms`);
      await second.getByRole("button", { name: "Discard and edit here" }).click();
      await second.getByRole("button", { name: "Edit here anyway" }).click();
      await second.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await first.getByText("Editing moved to another tab. Your newest changes here weren't kept.").waitFor({ timeout: 20_000 });
      await first.unrouteAll({ behavior: "ignoreErrors" });
      await clean(second);
    } finally {
      await done(context);
    }
  });

  test("two browsers meet a conflict: Keep my version saves from the newer revision, and Use the newer page loads it after its step", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const codm = await signedUpAccount(server, { email: newAddress("codm"), displayName: "Ash" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, codm.email, "dm");
    const made = await newPage(dm, campaign.id, "lore", "Contested");
    const a = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    const b = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, codm);
    try {
      for (const p of [a.page, b.page]) await p.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await editorOf(a.page).click();
      await a.page.keyboard.type("Bree's words.");
      await saved(a.page);
      await editorOf(b.page).tap();
      await b.page.keyboard.type("Ash's words.");
      await b.page.getByText("This page changed somewhere else while you were writing. Your version is kept on this device.").waitFor();
      assert.equal(await status(b.page), "Not saved");
      await layoutOk(b.page, PHONE, "conflict");
      await b.page.getByRole("button", { name: "Keep my version" }).tap();
      await saved(b.page);
      assert.ok((await storedJson(made.id)).includes("Ash's words."));
      assert.equal((await stored(made.id)).rev, 2);
      await a.page.keyboard.type(" More from Bree.");
      await a.page.getByText("This page changed somewhere else while you were writing. Your version is kept on this device.").waitFor();
      await a.page.getByRole("button", { name: "Use the newer page" }).click();
      await a.page.getByText("Load the newer page and delete your changes?").waitFor();
      await a.page.getByRole("button", { name: "Delete my changes" }).click();
      await editorOf(a.page).getByText("Ash's words.").waitFor();
      assert.equal(await editorOf(a.page).getByText("More from Bree.").count(), 0);
      await saved(a.page);
      assert.equal((await stored(made.id)).rev, 2, "loading the newer page saves nothing");
      // A new history: undo takes back nothing of the page loaded.
      await editorOf(a.page).click();
      await a.page.keyboard.press("ControlOrMeta+z");
      await editorOf(a.page).getByText("Ash's words.").waitFor();
      // Shown again with nothing unsaved, a tab loads what another saved meanwhile, so its next keystroke meets no conflict.
      await editorOf(b.page).tap();
      await lineEnd(b.page.keyboard);
      await b.page.keyboard.type(" Ash again.");
      await saved(b.page);
      await shownAgain(a.page);
      await editorOf(a.page).getByText("Ash again.", { exact: false }).waitFor();
      await editorOf(a.page).click();
      await lineEnd(a.page.keyboard);
      await a.page.keyboard.type(" Bree after.");
      await saved(a.page);
      assert.equal((await stored(made.id)).rev, 4);
      // A save made while a read is out waits for it, one request at a time, and goes after it with no conflict.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const sent = new Promise<void>((resolve) => (reached = resolve));
      await a.page.route(`**/api/campaigns/${campaign.id}/pages/${made.id}`, async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const response = await route.fetch();
        reached();
        await held;
        await route.fulfill({ response });
      });
      await shownAgain(a.page);
      await sent;
      await a.page.keyboard.type(" Last of Bree.");
      await sleep(2_000);
      assert.equal((await stored(made.id)).rev, 4, "the save waits for the read");
      assert.match(await status(a.page), /^Saving…/);
      release();
      // Once the held answer is given: an unroute with the handler still waiting would answer the read itself.
      await a.page.unrouteAll({ behavior: "wait" });
      await saved(a.page);
      await editorOf(a.page).getByText("Last of Bree.", { exact: false }).waitFor();
      await a.page.keyboard.type(" Truly.");
      await saved(a.page);
      assert.equal(await a.page.getByText("This page changed somewhere else while you were writing.", { exact: false }).count(), 0);
      assert.ok((await storedJson(made.id)).includes("Bree after. Last of Bree. Truly."));
      assert.equal((await stored(made.id)).rev, 6);
      await clean(a.page);
      await clean(b.page);
    } finally {
      await done(a.context);
      await done(b.context);
    }
  });
});

describe("autosave", () => {
  test("an edit made offline reads Offline, saved on this device and saves on reconnect, and a server error, a busy server and an answer that is not JSON retry with their words", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Flaky");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await editorOf(page).tap();
      await context.setOffline(true);
      await page.keyboard.type("Written offline.");
      await waitFor("Offline", async () => (await status(page)) === "Offline, saved on this device");
      await layoutOk(page, PHONE, "offline");
      await context.setOffline(false);
      await saved(page);
      assert.ok((await storedJson(made.id)).includes("Written offline."));
      // A 500, then a 429 with Retry-After, then a 200 that is not JSON, then the real route.
      const answers = [
        { status: 500, contentType: "application/json", body: '{"error":"internal"}' },
        { status: 429, contentType: "application/json", headers: { "retry-after": "3" }, body: '{"error":"busy"}' },
        { status: 200, contentType: "text/html", body: "<html>proxy</html>" },
      ];
      await page.route("**/body", async (route) => {
        const next = answers.shift();
        if (next) await route.fulfill(next);
        else await route.continue();
      });
      await page.keyboard.type(" Then flaky.");
      await page.getByText(/Trying again in \d seconds?\./).waitFor({ timeout: 10_000 });
      assert.match(await status(page), /^Saving…/);
      await layoutOk(page, PHONE, "retrying");
      await waitFor("every answer used", () => answers.length === 0, 20_000);
      await saved(page);
      assert.ok((await storedJson(made.id)).includes("Then flaky."));
      // A refusal stops autosave with its words, and is never sent again.
      await page.unrouteAll({ behavior: "wait" });
      // Moved to the trash by this DM elsewhere, so the line names Bree and offers Restore page (docs/design/m3-pages.md, Appendix G).
      await db.query("update pages set trashed_at = now(), trashed_by = (select id from users where email = $2) where id = $1", [made.id, dm.email]);
      await page.keyboard.type(" Too late.");
      await page.getByText("Bree moved this page to the trash while you were writing. Restore it to keep your changes.").waitFor();
      assert.equal(await status(page), "Not saved");
      // The page reads itself again and shows read only, the words and the unsaved text still there to copy.
      await page.getByRole("button", { name: "Copy my text" }).waitFor();
      await waitFor("read only", async () => (await editorOf(page).getAttribute("contenteditable")) === "false");
      await editorOf(page).getByText("Too late.", { exact: false }).waitFor();
      await page.getByText("Bree moved this page to the trash while you were writing. Restore it to keep your changes.").waitFor();
      // A newer body saved elsewhere, read when the tab comes back, leaves the text written here on the screen.
      const elsewhere = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Elsewhere." }] }] };
      await db.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [made.id, JSON.stringify(elsewhere)]);
      await shownAgain(page);
      await sleep(1_500);
      await editorOf(page).getByText("Too late.", { exact: false }).waitFor();
      assert.equal(await editorOf(page).getByText("Elsewhere.").count(), 0);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  for (const size of [PHONE, LAPTOP])
    test(`a new page says where to write, Add text and Add a secret use its empty line, and a click under the text goes to its end, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const { context, page } = await open(size, `/c/${campaign.id}/places`, dm);
      const inText = () => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label") === "Page text");
      /** What the page draws on its first line in place of text. */
      const drawnThere = () =>
        editorOf(page)
          .locator("> p")
          .first()
          .evaluate((el) => (globalThis as unknown as { getComputedStyle(el: unknown, part: string): { content: string } }).getComputedStyle(el, "::before").content);
      const make = async (name: string) => {
        await page.goto(`${server.origin}/c/${campaign.id}/places`);
        await page.getByRole("link", { name: "New place" }).click();
        await page.getByLabel("Name", { exact: true }).fill(name);
        await page.getByRole("button", { name: "Create page" }).click();
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        return { id: new URL(page.url()).pathname.split("/").at(-1)! };
      };
      /** The body's top-level blocks as the server holds them, each with its text. */
      const blocks = async (id: string) => {
        const { content } = (await stored(id)).body as { content: Array<{ type: string; content?: unknown }> };
        return content.map((b) => `${b.type}: ${[...JSON.stringify(b.content ?? []).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("")}`);
      };
      try {
        const docks = await make("The Docks");
        assert.equal(await drawnThere(), '"Write here"');
        await shots.take(page, `m3c-new-page-${size.width}`);
        // A laptop's keyboard is at hand, so the cursor stands in the text. A phone's would have to come up first.
        if (size.phone) {
          assert.equal(await inText(), false);
          await page.getByRole("button", { name: "Add text", exact: true }).tap();
        } else await waitFor("the cursor in the text", async () => (await inText()) || null);
        await page.keyboard.type("Tar and rope.");
        assert.notEqual(await drawnThere(), '"Write here"');
        await saved(page);
        assert.deepEqual(await blocks(docks.id), ["paragraph: Tar and rope."], "no empty line above the first words");

        // With words on the last line, Add text gives a line of its own, once.
        const addText = page.getByRole("button", { name: "Add text", exact: true });
        for (let i = 0; i < 2; i++) {
          await addText.click();
          await sleep(600);
        }
        await page.keyboard.type("Gulls.");
        await saved(page);
        assert.deepEqual(await blocks(docks.id), ["paragraph: Tar and rope.", "paragraph: Gulls."]);

        // Under everything the page holds, in line with its text.
        await page.getByRole("heading", { level: 1 }).or(page.getByRole("textbox", { name: "Title" })).first().click();
        await waitFor("the text left", async () => !(await inText()) || null);
        // A phone's bar stands at the bottom of the window until the text has been left for a moment.
        if (size.phone) await page.getByRole("toolbar", { name: "Formatting" }).waitFor({ state: "hidden" });
        const text = (await editorOf(page).boundingBox())!;
        const at = { x: text.x + 200, y: size.height - 20 };
        if (size.phone) await page.touchscreen.tap(at.x, at.y);
        else await page.mouse.click(at.x, at.y);
        await sleep(200);
        assert.equal(await inText(), !size.phone, size.phone ? "a tap there puts a phone's keyboard away" : "a click there goes to the text");
        if (!size.phone) {
          await page.keyboard.type(" Rats.");
          await saved(page);
          assert.deepEqual(await blocks(docks.id), ["paragraph: Tar and rope.", "paragraph: Gulls. Rats."]);
          // Text chosen by a drag that ends down there stays chosen.
          const line = (await editorOf(page).getByText("Tar and rope.").boundingBox())!;
          await page.mouse.move(line.x + 2, line.y + line.height / 2);
          await page.mouse.down();
          await page.mouse.move(at.x, at.y, { steps: 5 });
          await page.mouse.up();
          await sleep(200);
          assert.match(await page.evaluate(() => String((globalThis as unknown as { getSelection(): unknown }).getSelection())), /^Tar and rope\.\s+Gulls\. Rats\.$/);
        }

        await make("The Cellar");
        await page.getByRole("button", { name: "Add a secret", exact: true }).click();
        await page.keyboard.type("A door behind the casks.");
        await saved(page);
        await page.reload();
        await editorOf(page).getByText("A door behind the casks.").waitFor();
        assert.match(await editorOf(page).locator("> *").first().innerText(), /A door behind the casks\.$/, "no gap above the secret");
        await clean(page);
      } finally {
        await done(context);
      }
    });

  for (const size of [PHONE, LAPTOP])
    test(`the / and @ menus end inside a line and fade while more follow, scroll to the line the arrows reach, and keep off a phone's keyboard, also one that comes once they are open, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      for (const n of Array.from({ length: 9 }, (_, i) => i + 1)) await newPage(dm, campaign.id, "place", `Harbor ${n}`);
      const made = await newPage(dm, campaign.id, "lore", "The Tide");
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      // What an iPhone tells the page once its keyboard is up, since an emulated one has none.
      const inView = size.phone ? 508 : size.height;
      /** The menu's lines and where it ends, from its own top. */
      const seen = (name: string) =>
        page.getByRole("listbox", { name }).evaluate((list) => {
          type Box = { top: number; bottom: number };
          type El = { getBoundingClientRect(): Box; textContent: string; getAttribute(name: string): string | null; parentElement: El | null; querySelectorAll(s: string): Iterable<El> };
          let frame = list as unknown as El;
          while ((globalThis as unknown as { getComputedStyle(el: El): { position: string } }).getComputedStyle(frame).position !== "fixed") frame = frame.parentElement!;
          const { top, bottom } = frame.getBoundingClientRect();
          const lines = [...(list as unknown as El).querySelectorAll('[role="option"]')].map((el) => ({ words: el.textContent, chosen: el.getAttribute("aria-selected") === "true", top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom }));
          return { top, bottom, lines };
        });
      // Whether the menu fades out at its top, and at its end.
      const fades = () => Promise.all(["above", "under"].map(async (end) => (await page.locator(`[data-more=${end}]`).count()) === 1));
      /** What an iPhone tells the page as its keyboard comes or goes. */
      const keyboardLeaves = (height: number) =>
        page.evaluate((height) => {
          const { visualViewport } = globalThis as unknown as { visualViewport: { dispatchEvent(e: Event): void } };
          Object.defineProperty(visualViewport, "height", { configurable: true, value: height });
          visualViewport.dispatchEvent(new Event("resize"));
        }, height);
      const endsInside = ({ bottom, lines }: Awaited<ReturnType<typeof seen>>) => lines.some((line) => bottom > line.top + 14 && bottom < line.bottom - 14);
      try {
        await editorOf(page).click();
        if (size.phone) await keyboardLeaves(inView);
        await page.keyboard.type("/");
        let blocks = await seen("Blocks");
        assert.equal(blocks.lines.length, 12);
        assert.equal(blocks.lines[1]!.words, "Secret");
        assert.ok(endsInside(blocks), `more lines follow: ${JSON.stringify(blocks)}`);
        assert.deepEqual(await fades(), [false, true]);
        await shots.take(page, `m3c-slash-ends-inside-${size.width}`, { fullPage: false });
        for (let i = 0; i < 11; i++) await page.keyboard.press("ArrowDown");
        blocks = await seen("Blocks");
        const last = blocks.lines.at(-1)!;
        assert.deepEqual([last.words, last.chosen], ["Divider", true]);
        assert.ok(last.top >= blocks.top && last.bottom <= blocks.bottom, `the arrows' line shows: ${JSON.stringify(blocks)}`);
        await waitFor("a fade at the top alone", async () => (await fades()).join() === "true,false" || null);
        await shots.take(page, `m3c-slash-scrolled-${size.width}`, { fullPage: false });
        // Up again to a line that scrolls into view at the top, clear of the fade there (WORDS-FABLE-16).
        for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowUp");
        blocks = await seen("Blocks");
        const reached = blocks.lines.find((line) => line.chosen)!;
        assert.ok(reached.top >= blocks.top + 24, `clear of the fade: ${JSON.stringify(blocks)}`);
        assert.deepEqual(await fades(), [true, true]);
        for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowUp");
        await waitFor("a fade at the end alone", async () => (await fades()).join() === "false,true" || null);
        // Few enough to show whole, so the menu ends under the last.
        await page.keyboard.type("head");
        blocks = await seen("Blocks");
        assert.equal(blocks.lines.length, 3);
        assert.ok(blocks.lines[2]!.bottom <= blocks.bottom);
        await page.keyboard.press("Escape");

        // Low on the page, where a phone's keyboard stands close under the line.
        for (let i = 0; i < 5; i++) await page.keyboard.press("Backspace");
        for (let i = 0; i < 40 && (await cursorLine(page)).bottom < inView - 80; i++) await page.keyboard.press("Enter");
        await page.keyboard.type("/");
        blocks = await seen("Blocks");
        assert.ok(blocks.bottom <= inView, `over the keyboard: ${JSON.stringify([blocks.top, blocks.bottom, inView])}`);
        if (size.phone) {
          // A keyboard that grows a row of suggestions, or comes, with the menu open (WORDS-04).
          await keyboardLeaves(size.height);
          await waitFor("the menu under its line", async () => (await seen("Blocks")).top > (await cursorLine(page)).top || null);
          await keyboardLeaves(inView);
          await waitFor("the menu over the keyboard", async () => (await seen("Blocks")).bottom <= inView || null);
          await keyboardLeaves(inView - 100);
          await waitFor("the menu over a taller keyboard, which covers its line", async () => (await seen("Blocks")).bottom <= inView - 100 || null);
          await keyboardLeaves(inView);
        }
        // The page scrolls under it, and it stays beside its line.
        const apart = async () => {
          const [menu, line] = [await seen("Blocks"), await cursorLine(page)];
          return Math.min(Math.abs(line.top - menu.bottom), Math.abs(menu.top - line.bottom));
        };
        assert.ok((await apart()) < 12);
        await page.evaluate(() => {
          const win = globalThis as unknown as { document: { body: { style: { paddingBottom: string } } }; scrollBy(x: number, y: number): void };
          win.document.body.style.paddingBottom = "1000px";
          win.scrollBy(0, 60);
        });
        await waitFor("the menu beside its line once the page is scrolled", async () => (await apart()) < 12 || null);
        await page.keyboard.press("Backspace");
        await page.keyboard.type("@Harbor");
        await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /^Harbor 1/ }).waitFor();
        const pages = await seen("Pages");
        assert.ok(pages.bottom <= inView && endsInside(pages), `the page menu too: ${JSON.stringify(pages)}`);
        await shots.take(page, `m3c-page-menu-ends-inside-${size.width}`, { fullPage: false });
        await page.keyboard.press("Escape");
        await clean(page);
      } finally {
        await done(context);
      }
    });

  test("Saving… keeps to the line Saved stands on, so a save moves none of the text, at every width a phone has", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "person", "Mira Vell");
    const at = `/api/campaigns/${campaign.id}/pages/${made.id}`;
    // A Status that others read otherwise fills the line but for a word: "Person", "Dead", "the party sees Alive", "Saved".
    await pageRoute(dm, `${at}/properties`, { fields: { status: "alive" } });
    await pageRoute(dm, `${at}/properties`, { trueValues: { status: "dead" } });
    await pageRoute(dm, `${at}/audience`, { audience: "party" });
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editorOf(page).waitFor();
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      const top = async () => (await editorOf(page).boundingBox())!.y + (await page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY));
      const moved: string[] = [];
      for (let width = 320; width <= 430; width += 10) {
        await page.setViewportSize({ width, height: PHONE.height });
        await saved(page);
        let release = () => {};
        const held = new Promise<void>((go) => (release = go));
        await page.route("**/body", async (route) => {
          await held;
          await route.continue();
        });
        await editorOf(page).tap();
        const before = await top();
        await page.keyboard.type("x");
        await waitFor("Saving…", async () => (await status(page)) === "Saving…" || null);
        const during = await top();
        release();
        await saved(page);
        await page.unroute("**/body");
        if (during !== before || (await top()) !== before) moved.push(`${width} px: ${before}, ${during}, ${await top()}`);
      }
      assert.deepEqual(moved, []);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("a page left a moment after typing keeps that typing, and a save waiting to retry is never sent after a sign-out, nor under the account that signs in next", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const codm = await signedUpAccount(server, { email: newAddress("codm"), displayName: "Ash" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, codm.email, "dm");
    const made = await newPage(dm, campaign.id, "lore", "Left");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      // Leaving within the second a save waits for: the page sends it as it closes. The save is slow to land.
      await page.route("**/body", async (route) => {
        await sleep(1_500);
        await route.continue();
      });
      await page.keyboard.type("Typed, then left.");
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
      await page.waitForURL((url) => !url.pathname.includes("/pages/"));
      // Back at once: the page waits for this tab's own last save, rather than meeting it as another tab's, then reads it.
      await page.goBack();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      assert.equal(await page.getByText("This page is open for editing in another tab.", { exact: false }).count(), 0);
      await editorOf(page).getByText("Typed, then left.").waitFor();
      assert.ok((await storedJson(made.id)).includes("Typed, then left."));
      await page.unrouteAll({ behavior: "wait" });
      // A save still out when the page closes: the closing store waits for its answer, the closing editor sends nothing
      // more, and the closed page reads nothing more (D-261202-33).
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      await page.route("**/body", async (route) => {
        const response = await route.fetch();
        reached();
        await held;
        await route.fulfill({ response });
      });
      const revBefore = (await stored(made.id)).rev;
      await editorOf(page).click();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.type(" Held.");
      await out;
      const reads: string[] = [];
      const saves: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "GET" && req.url().endsWith(`/pages/${made.id}`)) reads.push(req.url());
        if (req.url().endsWith("/body")) saves.push(req.postData() ?? "");
      });
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
      await page.waitForURL((url) => !url.pathname.includes("/pages/"));
      release();
      await page.unrouteAll({ behavior: "wait" });
      await sleep(1_500);
      assert.deepEqual(reads, [], "the closed page sent no read");
      assert.deepEqual(saves, [], "the closing editor sent nothing more behind the save still out");
      assert.ok((await storedJson(made.id)).includes("Typed, then left. Held."));
      assert.equal((await stored(made.id)).rev, revBefore + 1, "saved once");
      await page.goBack();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).getByText("Held.", { exact: false }).waitFor();
      // Typing not yet sent when the page closes, behind a title change still out: the closing store sends it once the
      // title is answered, in order, and drops neither (D-261202-33).
      let releaseTitle = () => {};
      const titleHeld = new Promise<void>((resolve) => (releaseTitle = resolve));
      let titleReached = () => {};
      const titleOut = new Promise<void>((resolve) => (titleReached = resolve));
      await page.route("**/properties", async (route) => {
        titleReached();
        await titleHeld;
        await route.continue();
      });
      const title = page.getByRole("textbox", { name: "Title" });
      await title.fill("Left behind");
      await title.press("Enter");
      await titleOut;
      await editorOf(page).click();
      await page.keyboard.press("ControlOrMeta+End");
      const queued: string[] = [];
      page.on("request", (req) => {
        if (req.url().endsWith("/body")) queued.push(req.postData() ?? "");
      });
      await page.keyboard.type(" Queued.");
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
      await page.waitForURL((url) => !url.pathname.includes("/pages/"));
      await sleep(1_500);
      assert.deepEqual(queued, [], "the body save waits behind the title still out");
      releaseTitle();
      await page.unrouteAll({ behavior: "wait" });
      await waitFor("the body save the closing page queued", async () => (await storedJson(made.id)).includes("Typed, then left. Held. Queued."), 10_000);
      assert.equal(queued.length, 1, "the queued body save went once");
      assert.equal((await db.query<{ title: string }>("select title from pages where id = $1", [made.id])).rows[0]?.title, "Left behind");
      assert.equal((await stored(made.id)).rev, revBefore + 2, "saved once more");
      await page.goBack();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).getByText("Queued.", { exact: false }).waitFor();
      await editorOf(page).click();
      await page.keyboard.press("ControlOrMeta+End");
      // Every save fails for now, so one waits to retry when the device signs out.
      await page.route("**/body", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
      await page.keyboard.type(" Never sent.");
      await page.getByText(/Trying again in \d seconds?\./).waitFor({ timeout: 10_000 });
      // Every save from here, with the cookie it carried. One may go before the sign-out lands, under Bree's own.
      const sent: Array<string | null> = [];
      page.on("request", (req) => {
        if (req.url().endsWith("/body")) void req.headerValue("cookie").then((cookie) => sent.push(cookie));
      });
      // The copy on the device holds the waiting save, so Sign out asks first, and its step deletes the copy.
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByRole("button", { name: "Sign out anyway" }).click();
      await page.waitForURL(`${server.origin}/signin`);
      const before = sent.length;
      // Only the device's end mark is written back after the clear, a random value that names no one (M4-HELD-CROSS-TAB).
      assert.deepEqual(await page.evaluate(() => Object.keys((globalThis as unknown as { localStorage: Storage }).localStorage).filter((k) => k.startsWith("hoard.") && k !== "hoard.ended")), []);
      // From here a save would reach the server, under whichever cookie the device holds.
      await page.unrouteAll({ behavior: "wait" });
      await page.getByLabel("Email", { exact: true }).fill(codm.email);
      await page.getByLabel("Password", { exact: true }).fill(codm.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      // Past every retry step a waiting save would take: 2, 4 and 8 seconds.
      await sleep(15_000);
      assert.equal(sent.length, before, "no save went after the sign-out");
      for (const cookie of sent) assert.ok(cookie?.includes(`hoard=${dm.cookie}`), "every save went under Bree's own cookie");
      const body = await storedJson(made.id);
      assert.ok(body.includes("Typed, then left."));
      assert.equal(body.includes("Never sent."), false);
      assert.equal((await stored(made.id)).rev, 3);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("a page opened again while its closed screen's body save is out waits for it, reads nothing meanwhile, opens on that body and saves on top (M3B-ASTRA-16)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    for (const reachedFirst of [false, true]) {
      const made = await newPage(dm, campaign.id, "lore", reachedFirst ? "Reopened after" : "Reopened before");
      const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        // The save is held before the server sees it, or once the server has stored it, its answer held.
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let reached = () => {};
        const out = new Promise<void>((resolve) => (reached = resolve));
        await page.route("**/body", async (route) => {
          if (reachedFirst) {
            const response = await route.fetch();
            reached();
            await held;
            await route.fulfill({ response });
          } else {
            reached();
            await held;
            await route.continue();
          }
        });
        await editorOf(page).click();
        await page.keyboard.type("Draining.");
        await out;
        let readsWhileHeld = 0;
        let holding = true;
        page.on("request", (req) => {
          if (holding && req.method() === "GET" && req.url().endsWith(`/pages/${made.id}`)) readsWhileHeld++;
        });
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
        await page.waitForURL((url) => !url.pathname.includes("/pages/"));
        await page.goBack();
        await page.getByText("Loading the page…").waitFor();
        await sleep(500);
        assert.equal(readsWhileHeld, 0, "the reopened page read nothing while the closed one's body save was out");
        holding = false;
        release();
        await page.unrouteAll({ behavior: "wait" });
        await editorOf(page).getByText("Draining.").waitFor();
        assert.ok((await storedJson(made.id)).includes("Draining."));
        assert.equal((await stored(made.id)).rev, 1, "the closed screen's save was stored once");
        // The new editor opened on that revision, so its save goes on top of it, with no conflict. It writes once it takes the
        // page's lock, after its text shows.
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await editorOf(page).click();
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.type(" Then more.");
        await saved(page);
        assert.ok((await storedJson(made.id)).includes("Draining. Then more."));
        assert.equal((await stored(made.id)).rev, 2);
        assert.equal(await page.getByText("This page changed", { exact: false }).count(), 0);
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });

  test("typing made while a body save is out goes as the page closes, behind that save and built on its answer, so all of it is stored, the save held before or after the server stored it (D-261202-33)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    for (const reachedFirst of [false, true]) {
      const made = await newPage(dm, campaign.id, "lore", reachedFirst ? "Stored, answer held" : "Held before");
      const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let reached = () => {};
        const out = new Promise<void>((resolve) => (reached = resolve));
        await page.route("**/body", async (route) => {
          if (reachedFirst) {
            const response = await route.fetch();
            reached();
            await held;
            await route.fulfill({ response });
          } else {
            reached();
            await held;
            await route.continue();
          }
        });
        const saves: Array<{ baseRev: number; text: string }> = [];
        page.on("request", (req) => {
          if (req.url().endsWith("/body")) saves.push({ baseRev: (JSON.parse(req.postData() ?? "{}") as { baseRev: number }).baseRev, text: req.postData() ?? "" });
        });
        await editorOf(page).click();
        await page.keyboard.type("First.");
        await out;
        // Typed while that save is out, and the page left before any pause.
        await page.keyboard.type(" Second.");
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
        await page.waitForURL((url) => !url.pathname.includes("/pages/"));
        await sleep(500);
        assert.equal(saves.length, 1, "the typing since waits behind the save out");
        release();
        await waitFor("the typing made during the save, stored", async () => (await storedJson(made.id)).includes("First. Second."), 10_000);
        assert.equal((await stored(made.id)).rev, 2, "both saves stored, one after the other");
        assert.equal(saves.length, 2);
        assert.deepEqual(
          saves.map((s) => s.baseRev),
          [0, 1],
          "the second save was built on the first one's answer",
        );
        assert.ok(saves[1]!.text.includes("First. Second."));
        await page.unrouteAll({ behavior: "wait" });
        await page.goBack();
        await editorOf(page).getByText("First. Second.").waitFor();
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });

  test("typing not yet sent when the page goes to the trash under it says it was not saved, as a refused save does, and stays on screen to copy", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Under it");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      const saves: string[] = [];
      page.on("request", (req) => {
        if (req.url().endsWith("/body")) saves.push(req.postData() ?? "");
      });
      await editorOf(page).click();
      await page.keyboard.type("Unsent words.");
      // Within the second a save waits for, the tab reads the page again and finds it in the trash, moved there by this DM elsewhere.
      await db.query("update pages set trashed_at = now(), trashed_by = (select id from users where email = $2) where id = $1", [made.id, dm.email]);
      await shownAgain(page);
      await page.getByText("Bree moved this page to the trash while you were writing. Restore it to keep your changes.").waitFor();
      await page.getByRole("button", { name: "Copy my text" }).waitFor();
      assert.equal(await status(page), "Not saved");
      await editorOf(page).getByText("Unsent words.").waitFor();
      assert.deepEqual(saves, [], "the page refused the typing itself, as the route would, and sent nothing");
      await layoutOk(page, LAPTOP, "handed-over-refused");
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("a sign-in as another DM that this tab never hears of, as from a tab of an older version, while a body save is held, stores none of it, and the page says another sign-in took over and keeps nothing it read (D-261202-34, M3B-ASTRA-18)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("dm"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const made = await newPage(dm, campaign.id, "lore", "The Hidden Vault");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      await page.keyboard.type("Stored before the switch.");
      await saved(page);
      const revBefore = (await stored(made.id)).rev;
      const session = await sessionOf(dm);
      // The save leaves the page under Bree's sign-in and reaches the server only after the switch.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      const bound: Array<string | undefined> = [];
      await page.route("**/body", async (route) => {
        bound.push(route.request().headers()[PAGE_SESSION_HEADER]);
        reached();
        await held;
        await route.continue();
      });
      await page.keyboard.type(" Typed before the switch.");
      await out;
      // Bree signs out and the other DM signs in, which changes the cookie this tab sends, by a tab that tells this one
      // nothing, as one of an older version would. A tab of this version tells it at once (e2e/copies.e2e.ts), and the
      // server's refusal is what stays when it cannot.
      await db.query("delete from auth_sessions where user_id = (select id from users where email = $1)", [dm.email]);
      await useSession(context, server, other);
      release();
      await page.getByText("Another sign-in took over this device, so this page stopped. Reload to carry on.").waitFor();
      await page.unrouteAll({ behavior: "wait" });
      await sleep(1_500);
      assert.equal(bound.length, 1, "the page sent nothing more once the server said another sign-in took over");
      assert.equal(bound[0], session, "the save named the session it began under");
      assert.equal((await stored(made.id)).rev, revBefore, "nothing of the save was stored, under either sign-in");
      assert.equal((await storedJson(made.id)).includes("Typed before the switch."), false);
      // The stopped page keeps nothing it read or was typed into it: no title, no stored body, no typing.
      const html = await page.content();
      for (const text of ["The Hidden Vault", "Stored before the switch.", "Typed before the switch."]) assert.equal(html.includes(text), false, `the stopped page still holds "${text}"`);
      await layoutOk(page, LAPTOP, "body-session-changed");
      await clean(page);
    } finally {
      await done(context);
    }
  });
});

describe("text kept across a change of access", () => {
  test("text written as the campaign is archived stays, read only, with its line, Not saved and Copy my text, once the page has checked the campaign again, whether a refused save or the shell learns of it first, and saves once the campaign reopens, as a conflict when the page moved on (M3C-ASTRA-01, M3C-OPUS-7)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    for (const first of ["save", "shell"] as const) {
      const made = await newPage(dm, campaign.id, "lore", first === "save" ? "Archived by a save" : "Archived by the shell");
      const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await editorOf(page).click();
        await page.keyboard.type("Saved first.");
        await saved(page);
        if (first === "save") {
          // The next save meets the archive, which the editor says, and the page checks the campaign again.
          await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
          await page.keyboard.type(" Written as it was archived.");
        } else {
          // Typed and not yet sent when the tab is shown again: the shell learns of the archive before the page reads.
          await page.keyboard.type(" Written as it was archived.");
          await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
          await page.route(`**/pages/${made.id}`, async (route) => {
            await sleep(1_000);
            await route.continue();
          });
          await shownAgain(page);
        }
        await page.getByText("This campaign was archived while you were writing, so your last changes aren't saved. They stay on this device until a DM reopens it.").waitFor();
        await editorOf(page).getByText("Saved first. Written as it was archived.").waitFor();
        await page.getByRole("button", { name: "Copy my text" }).waitFor();
        assert.equal(await status(page), "Not saved");
        assert.equal(await editorOf(page).getAttribute("contenteditable"), "false");
        assert.equal((await storedJson(made.id)).includes("Written as it was archived."), false);
        await page.unrouteAll({ behavior: "wait" });
        await layoutOk(page, LAPTOP, `kept-archive-${first}`);
        // Reopened, editing comes back over the kept text, which saves from the revision it builds on: as it is when
        // nothing changed meanwhile, and as a conflict when another device saved the page meanwhile (M3C-OPUS-7). The
        // copy on the device holds it too, and the tab shown again sends it, the editor waiting for that send.
        const other = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Another device's words." }] }] };
        if (first === "save") await seedBody(made.id, other);
        await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
        await shownAgain(page);
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        if (first === "save") {
          await page.getByText("This page changed somewhere else while you were writing. Your version is kept on this device.").waitFor();
          await editorOf(page).getByText("Saved first. Written as it was archived.").waitFor();
          assert.ok((await storedJson(made.id)).includes("Another device's words."), "the kept text did not overwrite the newer page");
        } else {
          await waitFor("the kept text, stored", async () => (await storedJson(made.id)).includes("Saved first. Written as it was archived."), 15_000);
          await saved(page);
        }
        await clean(page);
      } finally {
        await done(context);
        await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
      }
    }
  });

  // Kept text saves from the revision it builds on, which the editor reads once it holds the page, even when this device
  // sent the text first (M3C-OPUS-7). Text the page already stores has nothing left to send, so the next edit saves on
  // the stored revision, whichever read the editor opened on (FLK1-OPUS-1).
  const sentFirst = {
    prompt: "",
    late: ", though the page's reads answer late, so the one the editor opens on went before this device's copy of the text was stored",
    closed: ", though this device's copy stored the text while the page was closed, so the page's first read holds it",
  } as const;
  for (const how of ["prompt", "late", "closed"] as const) {
    test(`a Player made a Viewer while writing their own page keeps the text read only with its line, and once a Player again saves it from where it was, then reads Saved${sentFirst[how]}, and the next edit saves on top (M3C-ASTRA-01, M3C-OPUS-7, FLK1-OPUS-1)`, async () => {
      // A later run's sign-ups would take the tests after it past the 30 invites one address redeems in an hour, so each
      // run starts clear of the limits, as the sign-out rounds below do.
      await clearLoopbackLimits();
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, player.email, "player");
      const own = await newPage(player, campaign.id, "character", "Corin's notes");
      const setRole = (role: string) => db.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email, role]);
      const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${own.id}`, player);
      try {
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await editorOf(page).click();
        await page.keyboard.type("Saved first.");
        await saved(page);
        const rev = (await stored(own.id)).rev;
        await setRole("viewer");
        await page.keyboard.type(" Written as a Viewer.");
        await page.getByText("You can't edit this page any more. Your unsaved changes are kept on this device.").waitFor();
        await editorOf(page).getByText("Saved first. Written as a Viewer.").waitFor();
        await page.getByRole("button", { name: "Copy my text" }).waitFor();
        assert.equal(await status(page), "Not saved");
        assert.equal(await editorOf(page).getAttribute("contenteditable"), "false");
        assert.equal((await stored(own.id)).rev, rev);
        await layoutOk(page, LAPTOP, "kept-viewer");
        // A Player again: editing comes back over the kept text, which saves from the revision it builds on.
        if (how === "late") {
          // Each read answers with the page as the server held it when it went, as a slow server's do, so the page's
          // read under the new role can answer after this device's copy sender stored the kept text.
          await page.route((url) => /\/pages\/[0-9a-f-]{36}$/.test(url.pathname), async (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            const response = await route.fetch();
            await sleep(400);
            await route.fulfill({ response }).catch(() => undefined);
          });
        }
        // The page closes over the kept text, which the tab keeps for the page's next editor, and the device's copy too.
        if (how === "closed") await goInApp(page, `/c/${campaign.id}`);
        await setRole("player");
        await shownAgain(page);
        if (how === "closed") {
          // The tab shown again sends the copy while no editor holds the page, and the page opens again after.
          await waitFor("the kept text, stored", async () => (await storedJson(own.id)).includes("Saved first. Written as a Viewer."), 15_000);
          await goInApp(page, `/c/${campaign.id}/pages/${own.id}`);
          await editorOf(page).getByText("Saved first. Written as a Viewer.").waitFor();
        }
        await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
        await waitFor("the kept text, stored", async () => (await storedJson(own.id)).includes("Saved first. Written as a Viewer."), 15_000);
        assert.equal((await stored(own.id)).rev, rev + 1);
        await saved(page);
        assert.equal(await page.getByText("You can't edit this page any more", { exact: false }).count(), 0);
        await editorOf(page).click();
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.type(" Typed after.");
        await waitFor("the next edit, stored", async () => (await storedJson(own.id)).includes("Typed after."), 15_000);
        await saved(page);
        assert.equal((await stored(own.id)).rev, rev + 2, "the next edit saved on the stored revision");
        assert.equal(await page.getByText("This page changed somewhere else while you were writing.", { exact: false }).count(), 0);
        await clean(page);
      } finally {
        await done(context);
      }
    });
  }

  test("text kept as a DM made a Player loses the page goes once the page answers 404, so it never comes back when the account is a DM again (M3C-ASTRA-01, section 5.6)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const ash = await signedUpAccount(server, { email: newAddress("ash"), displayName: "Ash" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, ash.email, "dm");
    const setRole = (role: string) => db.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, ash.email, role]);
    const made = await newPage(dm, campaign.id, "lore", "Harbor notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, ash);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      await page.keyboard.type("Saved first.");
      await saved(page);
      // A Player reads no DM's page. The save is refused, the campaign's answer lands first, so the closing editor keeps
      // its text while the page is checked, and the page's own read answers 404 a second later.
      await page.route(`**/pages/${made.id}`, async (route) => {
        await sleep(1_000);
        await route.continue();
      });
      await setRole("player");
      await page.keyboard.type(" Typed as a Player.");
      await page.getByText("This page isn't available", { exact: false }).waitFor({ timeout: 15_000 });
      await page.unrouteAll({ behavior: "wait" });
      await setRole("dm");
      await shownAgain(page);
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).getByText("Saved first.").waitFor();
      await sleep(1_500);
      assert.equal(await editorOf(page).getByText("Typed as a Player.", { exact: false }).count(), 0, "the text kept for a page now gone stays gone");
      assert.equal(await page.getByRole("button", { name: "Copy my text" }).count(), 0);
      assert.equal(await status(page), "Saved");
      assert.equal((await storedJson(made.id)).includes("Typed as a Player."), false);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("kept text stays through Edit here and through the page's own earlier hold closing, and saves from where it was, rather than giving way to the stored page and reading Saved (M3C-OPUS-11)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const setRole = (role: string) => db.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email, role]);
    // Edit here: the text kept read only as a Viewer, a Player again while another tab holds the page.
    const own = await newPage(player, campaign.id, "character", "Corin's notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${own.id}`, player);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      await page.keyboard.type("Saved first.");
      await saved(page);
      await setRole("viewer");
      await page.keyboard.type(" Kept through Edit here.");
      await page.getByText("You can't edit this page any more. Your unsaved changes are kept on this device.").waitFor();
      await setRole("player");
      const other = await openPage(context, `/c/${campaign.id}/pages/${own.id}`);
      await other.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await shownAgain(page);
      await page.getByText("This page is open for editing in another tab.", { exact: false }).waitFor();
      await editorOf(page).getByText("Saved first. Kept through Edit here.").waitFor();
      await page.getByRole("button", { name: "Edit here" }).click();
      await waitFor("the kept text, stored", async () => (await storedJson(own.id)).includes("Saved first. Kept through Edit here."), 15_000);
      await saved(page);
      await clean(page);
      await clean(other);
    } finally {
      await done(context);
    }
    // The page's own earlier hold still closing: a Player made a DM as a save goes, which fails for now. The page shows
    // again first, its new editor waits for the closing hold, and the text kept when the save fails reaches it.
    const second = await newPage(player, campaign.id, "character", "Corin's journal");
    const again = await open(LAPTOP, `/c/${campaign.id}/pages/${second.id}`, player);
    try {
      await again.page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(again.page).click();
      await again.page.keyboard.type("Saved first.");
      await saved(again.page);
      let failed = false;
      await again.page.route("**/body", async (route) => {
        if (failed) return route.continue();
        failed = true;
        await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' });
      });
      await again.page.keyboard.type(" Kept through the closing hold.");
      await setRole("dm");
      await shownAgain(again.page);
      await waitFor("the kept text, stored", async () => (await storedJson(second.id)).includes("Saved first. Kept through the closing hold."), 15_000);
      assert.ok(failed, "the closing save failed for now");
      await editorOf(again.page).getByText("Saved first. Kept through the closing hold.").waitFor();
      await saved(again.page);
      await clean(again.page);
    } finally {
      await done(again.context);
    }
  });

  test("text kept as a page closes builds on the revision its save still out was stored as after the close, so it saves when the page opens again rather than meeting this tab's own save as a conflict (M3C-OPUS-12)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Behind a save");
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const { context, page } = await open(LAPTOP, path, dm);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      await page.keyboard.type("A.");
      await saved(page);
      // The next save is held until the page has closed and is then stored. The one handed over behind it fails for now.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const out = new Promise<void>((resolve) => (reached = resolve));
      let saves = 0;
      await page.route("**/body", async (route) => {
        saves++;
        if (saves === 1) {
          reached();
          await held;
          return route.continue();
        }
        if (saves === 2) return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' });
        return route.continue();
      });
      await page.keyboard.type(" B.");
      await out;
      await page.keyboard.type(" C.");
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
      await page.waitForURL((url) => !url.pathname.includes("/pages/"));
      release();
      await waitFor("the save out, stored, and the one behind it, failed", async () => saves >= 2, 10_000);
      await waitFor("B stored", async () => (await storedJson(made.id)).includes("A. B."), 10_000);
      await sleep(500);
      await page.goBack();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await waitFor("the kept text, stored", async () => (await storedJson(made.id)).includes("A. B. C."), 15_000);
      assert.equal(await page.getByText("This page changed somewhere else while you were writing.", { exact: false }).count(), 0);
      await saved(page);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("text past the size bound after a save that stored the text before it stays, with its line, once an archive closes the editor, rather than reading as stored (M3C-ASTRA-09)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Near the bound");
    // A body 30 bytes short of 256 KiB, as the check measures it.
    const sized = (n: number) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(n) }] }] });
    const measured = checkBody(sized(1));
    assert.ok(measured.ok);
    await seedBody(made.id, sized(BODY_MAX_BYTES - 30 - (measured.bytes - 1)));
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await editorOf(page).click();
      // The paragraph runs thousands of lines, so the typing starts where the click lands, in its middle.
      await page.keyboard.type("A.");
      await saved(page);
      const rev = (await stored(made.id)).rev;
      // Past the bound: autosave stops here, and sends nothing more.
      await page.keyboard.type("B".repeat(40));
      await page.getByText(/over the 256 KiB a page may hold/).waitFor();
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await shownAgain(page);
      await page.getByRole("button", { name: "Copy my text" }).waitFor();
      await page.getByText(/over the 256 KiB a page may hold/).waitFor();
      assert.ok(((await editorOf(page).textContent()) ?? "").includes(`A.${"B".repeat(40)}`), "the text past the bound stays");
      assert.equal(await status(page), "Not saved");
      assert.equal(await editorOf(page).getAttribute("contenteditable"), "false");
      assert.equal((await stored(made.id)).rev, rev);
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("text a page left with its save still out held is never kept for the sign-in after a sign-out, the same account's or another DM's, whether its close settles before or after the page opens again (M3C-ASTRA-08, M3C-SEC-05, M3C-OPUS-10)", async () => {
    for (const same of [true, false]) {
      for (const settledFirst of [true, false]) {
        // Each round's own accounts, since the sign-out in the browser ends the DM's session. Eight sign-ups and four
        // sign-ins from one address meet the server's limits, which the rounds start clear of, as the suite does.
        await clearLoopbackLimits();
        const dm = await signedUpAccount(server, { displayName: "Bree" });
        const codm = await signedUpAccount(server, { email: newAddress("codm"), displayName: "Ash" });
        const campaign = await newCampaign(server, dm, "Lanterns of Vel");
        await addMember(campaign.id, codm.email, "dm");
        const next = same ? dm : codm;
        const made = await newPage(dm, campaign.id, "lore", `Signed out, ${same ? "the same" : "another"}, ${settledFirst ? "settled" : "opened"} first`);
        const path = `/c/${campaign.id}/pages/${made.id}`;
        let release = () => {};
        const { context, page } = await open(LAPTOP, path, dm);
        try {
          await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
          await editorOf(page).click();
          await page.keyboard.type("Saved first.");
          await saved(page);
          // The next save is held until the test answers it, after the sign-out.
          const held = new Promise<void>((resolve) => (release = resolve));
          let reached = () => {};
          const out = new Promise<void>((resolve) => (reached = resolve));
          await page.route("**/body", async (route) => {
            reached();
            await held;
            await route.continue();
          });
          await page.keyboard.type(" Held.");
          await out;
          // Left with the save still out, which the closed page's store keeps until it is answered, then signed out.
          await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lore", exact: true }).click();
          await page.waitForURL((url) => !url.pathname.includes("/pages/"));
          // The page's copy on the device holds the save still out, so Sign out asks first, and its step deletes the copy.
          await page.getByRole("button", { name: "Account: Bree" }).click();
          await page.getByRole("button", { name: "Sign out" }).click();
          await page.getByRole("button", { name: "Sign out anyway" }).click();
          await page.waitForURL(`${server.origin}/signin`);
          await page.getByLabel("Email", { exact: true }).fill(next.email);
          await page.getByLabel("Password", { exact: true }).fill(next.password);
          await page.getByRole("button", { name: "Sign in" }).click();
          await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
          const sent: string[] = [];
          page.on("request", (req) => {
            if (req.url().endsWith("/body")) sent.push(req.postData() ?? "");
          });
          // The closing editor's save stays unanswered, so its close settles by its 10 second bound, under the sign-in that
          // came next, before or after the page opens again in this tab, as a link opens it, with what the tab holds in memory.
          if (settledFirst) {
            await sleep(11_000);
            await goInApp(page, path);
          } else {
            await goInApp(page, path);
            await sleep(11_000);
          }
          await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
          await editorOf(page).getByText("Saved first.").waitFor();
          await sleep(1_500);
          assert.equal(await editorOf(page).getByText("Held.", { exact: false }).count(), 0, "no text of the sign-in that ended");
          assert.equal(await page.getByRole("button", { name: "Copy my text" }).count(), 0);
          assert.equal(await status(page), "Saved");
          assert.deepEqual(sent, [], "no save went under the sign-in after it");
          assert.equal((await storedJson(made.id)).includes("Held."), false);
          // The held save goes at last, under the cookie of the sign-in that ended, which the server refuses.
          release();
          await page.unrouteAll({ behavior: "wait" });
          await sleep(500);
          assert.equal((await storedJson(made.id)).includes("Held."), false);
          await clean(page);
        } finally {
          release();
          await done(context);
        }
      }
    }
    await clearLoopbackLimits();
  });

  test("a page whose editor code fails to load shows its text read only, with a line and Reload, and never reloads by itself (D-261202-35)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "No editor");
    await seedBody(made.id, EVERY_NODE);
    const context = await newContext(LAPTOP, dm);
    try {
      await context.route("**/assets/PageEditor-*", (route) => route.fulfill({ status: 404, body: "" }));
      // Not watched for console errors: React reports the error its boundary caught.
      const page = await context.newPage();
      let loads = 0;
      page.on("load", () => loads++);
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${made.id}`);
      await page.getByText("The editor couldn't load, so this page shows read only. Reload to edit it.").waitFor();
      const region = page.getByRole("region", { name: "Page text" });
      await region.getByText("The end.").waitFor();
      // Every block, not only paragraphs, and a hard break as a new line (M3C-OPUS-9, M3C-OWNER-1).
      await region.getByRole("heading", { level: 1, name: "Saltmere of the Drowned Bells" }).waitFor();
      await region.getByRole("listitem").filter({ hasText: /^nested$/ }).waitFor();
      const heard = await region.ariaSnapshot();
      assert.match(heard, /listitem:\n\s+- text: "Done:"\n\s+- paragraph: done\n/);
      assert.match(heard, /listitem:\n\s+- text: "Not done:"\n\s+- paragraph: to do\n/);
      assert.equal(await region.getByRole("checkbox").count(), 0, "nothing here can be ticked");
      await region.getByRole("columnheader", { name: "Owes" }).waitFor();
      await region.getByRole("cell", { name: "Mira Vell" }).waitFor();
      assert.equal(await region.getByRole("link", { name: "docks" }).getAttribute("href"), "https://example.com/docks");
      assert.match(await region.locator("p").filter({ hasText: "then leave" }).innerText(), /docks\nthen leave/);
      await page.getByRole("button", { name: "Reload" }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Page text" }).count(), 0, "no editor");
      await sleep(1_500);
      assert.equal(loads, 1, "it never reloaded by itself");
      await layoutOk(page, LAPTOP, "editor-failed");
      // A body with no paragraph at its top shows whole too (M3C-ASTRA-10).
      const blocksOnly = await newPage(dm, campaign.id, "lore", "Blocks only");
      const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
      await seedBody(blocksOnly.id, {
        type: "doc",
        content: [
          { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Only blocks" }] },
          { type: "bulletList", content: [{ type: "listItem", content: [para("Listed")] }] },
          { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [para("Checked")] }] },
          { type: "blockquote", content: [para("Quoted")] },
          { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [para("Celled")] }] }] },
        ],
      });
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${blocksOnly.id}`);
      await page.getByText("The editor couldn't load, so this page shows read only. Reload to edit it.").waitFor();
      await region.getByRole("heading", { level: 2, name: "Only blocks" }).waitFor();
      await region.getByRole("listitem").filter({ hasText: /^Listed$/ }).waitFor();
      assert.match(await region.ariaSnapshot(), /listitem:\n\s+- text: "Done:"\n\s+- paragraph: Checked\n/);
      await region.getByText("Quoted").waitFor();
      await region.getByRole("cell", { name: "Celled" }).waitFor();
      assert.deepEqual(await violations(page), []);
    } finally {
      await done(context);
    }
  });
});

/** The handles of EVERY_SHAPE's links: two to a page the test makes, and two that name no row, as dead links do. */
const LINKED = { mention: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", pageLink: "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", inner: "a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d", deadMention: "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f", deadPageLink: "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a" };

/** EVERY_NODE with what else a line or a table can hold: runs of marks, spaces and a tab, lines ending empty or in a hard break, spans and widths, lists inside a checklist and a quote, and mentions and page links, live and dead. */
const EVERY_SHAPE = {
  type: "doc",
  content: [
    ...EVERY_NODE.content,
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Ask " },
        { type: "pageMention", attrs: { link: LINKED.mention, text: "Mira Vell" } },
        { type: "text", text: " at " },
        { type: "text", marks: [{ type: "pageLink", attrs: { link: LINKED.pageLink } }], text: "the old " },
        // A mention under the page link continues its run, so the run's Status mark draws once (B5-OPUS-09).
        { type: "pageMention", attrs: { link: LINKED.inner, text: "Mira" }, marks: [{ type: "pageLink", attrs: { link: LINKED.pageLink } }] },
        { type: "text", marks: [{ type: "bold" }, { type: "pageLink", attrs: { link: LINKED.pageLink } }], text: " docks" },
        { type: "text", text: ", then " },
        { type: "pageMention", attrs: { link: LINKED.deadMention, text: "Corin" } },
        { type: "text", text: " near " },
        { type: "text", marks: [{ type: "pageLink", attrs: { link: LINKED.deadPageLink } }], text: "Salt" },
        { type: "text", text: "." },
      ],
    },
    { type: "paragraph", content: [{ type: "text", text: "Two  spaces\tand a tab, " }, { type: "text", marks: [{ type: "bold" }], text: "a " }, { type: "text", marks: [{ type: "bold" }, { type: "italic" }], text: "b" }, { type: "text", marks: [{ type: "italic" }], text: " c " }, { type: "text", marks: [{ type: "link", attrs: { href: "https://example.com/m" } }], text: "see " }, { type: "text", marks: [{ type: "link", attrs: { href: "https://example.com/m" } }, { type: "bold" }], text: "Mira" }, { type: "hardBreak" }] },
    { type: "paragraph" },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", marks: [{ type: "bold" }], text: "Bold" }, { type: "text", text: " heading" }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "outer" }] }, { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "inner" }] }] }] }] }] },
    { type: "blockquote", content: [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "quoted item" }] }] }] }] },
    {
      type: "table",
      content: [
        { type: "tableRow", content: [{ type: "tableHeader", attrs: { colspan: 2, rowspan: 1, colwidth: [140, 120] }, content: [{ type: "paragraph", content: [{ type: "text", text: "Wide" }] }] }, { type: "tableHeader", attrs: { colspan: 1, rowspan: 1, colwidth: [160] }, content: [{ type: "paragraph", content: [{ type: "text", text: "Third" }] }] }] },
        { type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 1, rowspan: 2, colwidth: null }, content: [{ type: "paragraph", content: [{ type: "text", text: "Tall" }] }] }, ...["b", "c"].map((t) => ({ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] }))] },
        { type: "tableRow", content: ["e", "f"].map((t) => ({ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] })) },
      ],
    },
  ],
};

/**
 * EVERY_SHAPE with an image after its quote, described, as the body route
 * takes it once the image is the page's, and a secret after the image,
 * framed for its DM (docs/design/m4-audiences.md, section 5.9).
 */
function everyShapeWith(image: string): typeof EVERY_SHAPE {
  const content: unknown[] = [...EVERY_SHAPE.content];
  content.splice(
    content.length - 1,
    0,
    { type: "image", attrs: { asset: image, alt: "The harbor at dusk" } },
    {
      type: "secret",
      attrs: { id: "3f1e2d4c-5b6a-4789-8a0b-1c2d3e4f5a6b" },
      content: [
        { type: "paragraph", content: [{ type: "text", text: "The keeper " }, { type: "text", marks: [{ type: "italic" }], text: "lies" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "secret item" }] }] }] },
      ],
    },
  );
  return { ...EVERY_SHAPE, content } as typeof EVERY_SHAPE;
}

/** An image uploaded for a page through its route, for a body that holds it. */
async function uploadedImage(account: TestAccount, campaignId: string, pageId: string): Promise<string> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages/${pageId}/images`, {
    method: "POST",
    headers: { "content-type": "image/png", origin: server.origin, "sec-fetch-site": "same-origin", cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: new Uint8Array(await flat(480, 240, { color: { r: 30, g: 90, b: 140 } }).png().toBuffer()),
  });
  if (res.status !== 200) throw new Error(`an upload answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { image: { id: string } }).image.id;
}

/** Each node and mark type a body holds. */
function typesIn(node: unknown, into = new Set<string>()): Set<string> {
  const n = node as { type?: string; content?: unknown[]; marks?: Array<{ type: string }> };
  if (n.type) into.add(n.type);
  for (const mark of n.marks ?? []) into.add(mark.type);
  for (const child of n.content ?? []) typesIn(child, into);
  return into;
}

/** A drawn element as the test compares it: its tag, what of it shows, its box against the body's, and its children. */
type Drawn = { tag?: string; text?: string; attrs?: Record<string, unknown>; style?: string; box?: number[]; children?: Drawn[] };

/**
 * A body as drawn: each element's tag, the attributes that change what it
 * shows, its look and its box against the body's own, in order. What only
 * the editor's DOM holds for its own work is left out: Chrome's separator
 * image, the hidden span TipTap gives a checklist's box its name with, the
 * wrappers TipTap puts around a React node view, an image's or a secret's,
 * and around a secret's blocks, whose children stand in their place, and a
 * secret's first line, whose label opens the audience picker in a DM's
 * editor alone, and is compared by itself (`labelsDrawn()`). A Status
 * mark's word for a screen reader counts as its icon's label, which the
 * editor gives it, where the body holds it hidden after the icon.
 */
async function drawnBody(page: Page, selector: string): Promise<{ width: number; height: number; tree: Drawn[] }> {
  return page.evaluate((sel) => {
    const doc = (globalThis as unknown as { document: { querySelector(s: string): HTMLElementLike | null } }).document;
    type HTMLElementLike = {
      nodeType: number;
      data: string;
      tagName: string;
      classList: { contains(c: string): boolean };
      parentElement: HTMLElementLike | null;
      nextElementSibling: (HTMLElementLike & { textContent: string }) | null;
      childNodes: ArrayLike<HTMLElementLike>;
      hasAttribute(n: string): boolean;
      getAttribute(n: string): string | null;
      getBoundingClientRect(): { x: number; y: number; width: number; height: number };
      colSpan: number;
      rowSpan: number;
      checked: boolean;
      style: { width: string; minWidth: string };
    };
    const styleOf = (globalThis as unknown as { getComputedStyle(e: unknown, pseudo?: string): Record<string, string> }).getComputedStyle;
    const root = doc.querySelector(sel)!;
    const origin = root.getBoundingClientRect();
    const LOOK = ["display", "color", "fontSize", "fontWeight", "fontStyle", "lineHeight", "whiteSpace", "textDecorationLine", "listStyleType", "marginTop", "paddingLeft", "borderTopWidth", "borderTopColor", "borderLeftWidth", "borderLeftColor", "backgroundColor", "opacity"];
    const visit = (node: HTMLElementLike): Drawn | Drawn[] | null => {
      if (node.nodeType === 3) return node.data === "" ? null : { text: node.data };
      if (node.nodeType !== 1) return null;
      const tag = node.tagName.toLowerCase();
      if (node.classList.contains("react-renderer") || node.classList.contains("hoard-secret-content") || node.hasAttribute("data-node-view-content-react")) return Array.from(node.childNodes).flatMap((child) => visit(child) ?? []);
      if (tag === "div" && node.getAttribute("contenteditable") === "false" && node.parentElement?.classList.contains("hoard-secret")) return null;
      if (tag === "img" && node.classList.contains("ProseMirror-separator")) return null;
      if (tag === "span" && node.parentElement?.tagName === "LABEL") return null;
      if (node.classList.contains("hoard-sr")) return null;
      const attrs: Record<string, unknown> = {};
      for (const name of ["href", "target", "rel", "start", "data-type", "data-checked", "aria-label"]) if (node.hasAttribute(name)) attrs[name] = node.getAttribute(name);
      if (tag === "td" || tag === "th") Object.assign(attrs, { colSpan: node.colSpan, rowSpan: node.rowSpan });
      if (tag === "input") attrs.checked = node.checked;
      if (tag === "svg" && node.nextElementSibling?.classList.contains("hoard-sr")) attrs["aria-label"] = node.nextElementSibling.textContent;
      if (tag === "table" || tag === "col") Object.assign(attrs, { width: node.style.width, minWidth: node.style.minWidth });
      // A checklist's checkbox is drawn by its label, unseen itself, so only its state and name count.
      const look = styleOf(node);
      let style = tag === "input" ? "" : LOOK.map((name) => look[name]).join(" | ");
      if (tag === "label") {
        const box = styleOf(node, "::after");
        style += ` || ${["content", "width", "height", "borderTopWidth", "borderTopColor", "backgroundColor"].map((name) => box[name]).join(" | ")}`;
      }
      const b = node.getBoundingClientRect();
      // What is drawn nowhere, as the checkbox of a list somebody only reads, has no place to compare.
      const box = look.display === "none" ? [0, 0, 0, 0] : [b.x - origin.x, b.y - origin.y, b.width, b.height].map((n) => Math.round(n));
      return { tag, attrs, style, box, children: Array.from(node.childNodes).flatMap((child) => visit(child) ?? []) };
    };
    return { width: Math.round(origin.width), height: Math.round(origin.height), tree: Array.from(root.childNodes).flatMap((child) => visit(child) ?? []) };
  }, selector);
}

/** Each secret's label, its sign and its words, as drawn: a control for a DM who edits, and words alone before the editor arrives. */
async function labelsDrawn(page: Page, selector: string): Promise<{ box: number[]; color: string; size: string }[]> {
  return page.evaluate((sel) => {
    type El = { getBoundingClientRect(): { x: number; y: number; width: number; height: number }; querySelector(s: string): El; querySelectorAll(s: string): Iterable<El> };
    const { document: doc, getComputedStyle: styleOf } = globalThis as unknown as { document: El; getComputedStyle(e: El): { color: string; fontSize: string } };
    const root = doc.querySelector(sel);
    const origin = root.getBoundingClientRect();
    return [...root.querySelectorAll(".hoard-secret > div:first-child")].flatMap((line) =>
      [line.querySelector("svg"), line.querySelector("[data-words]")].map((el) => {
        const b = el.getBoundingClientRect();
        return { box: [b.x - origin.x, b.y - origin.y, b.width, b.height].map((n) => Math.round(n)), color: styleOf(el).color, size: styleOf(el).fontSize };
      }),
    );
  }, selector);
}

/** That two drawings hold the same elements, attributes and look, and each box within a pixel of the other's. */
function sameDrawing(actual: { width: number; height: number; tree: Drawn[] }, expected: { width: number; height: number; tree: Drawn[] }, what: string): void {
  assert.equal(actual.width, expected.width, `${what}: the body's width`);
  assert.ok(Math.abs(actual.height - expected.height) <= 1, `${what}: ${actual.height} px tall, the editor's ${expected.height}`);
  const boxes = (tree: Drawn[]): number[][] => tree.flatMap((d) => (d.box ? [d.box, ...boxes(d.children ?? [])] : []));
  const shape = (tree: Drawn[]): Drawn[] => tree.map(({ box: _box, children, ...rest }) => (children ? { ...rest, children: shape(children) } : rest));
  assert.deepEqual(shape(actual.tree), shape(expected.tree), what);
  const a = boxes(actual.tree);
  const e = boxes(expected.tree);
  for (let i = 0; i < e.length; i++) assert.ok(a[i]!.every((n, j) => Math.abs(n - e[i]![j]!) <= 1), `${what}: element ${i} at ${a[i]!.join(",")}, the editor's at ${e[i]!.join(",")}`);
}

/**
 * The rhythm of a page's text (docs/design/ux-pass.md, section 5): no space
 * before its first block or after its last, a heading closer to what it
 * heads than to what it follows, twice as close or more over ordinary text
 * or a list, and a list's items closer than paragraphs. What keeps a larger
 * space of its own, such as a table or a quote, keeps it under a heading.
 */
function assertRhythm(body: { height: number; tree: Drawn[] }): void {
  const gaps = (blocks: Drawn[]) => blocks.slice(1).map((block, i) => block.box![1]! - (blocks[i]!.box![1]! + blocks[i]!.box![3]!));
  const last = body.tree.at(-1)!.box!;
  assert.equal(body.tree[0]!.box![1], 0, "the text starts with its first block");
  assert.ok(Math.abs(last[1]! + last[3]! - body.height) <= 1, "the text ends with its last block");
  const between = gaps(body.tree);
  const headings = body.tree.flatMap((block, i) => (/^h[1-3]$/.test(block.tag!) && i > 0 && i < body.tree.length - 1 ? [i] : []));
  assert.ok(headings.length > 0, "the text has a heading inside it");
  for (const i of headings) {
    const [above, below, next] = [between[i - 1]!, between[i]!, body.tree[i + 1]!.tag!];
    const words = `a heading ${above} px after what it follows and ${below} px before the ${next} it heads`;
    assert.ok(above > below, words);
    if (["p", "ul", "ol"].includes(next)) assert.ok(above >= 2 * below - 1, words);
    else assert.ok(Math.abs(below - (next === "hr" ? 24 : 16)) <= 1, words);
  }
  for (const [i, gap] of between.entries()) assert.ok(gap >= 8, `the ${body.tree[i]!.tag} and the ${body.tree[i + 1]!.tag} after it stand ${gap} px apart`);
  const lists = body.tree.filter((block) => block.tag === "ul" || block.tag === "ol").filter((block) => block.children!.length > 1);
  for (const list of lists) for (const gap of gaps(list.children!)) assert.ok(gap >= 2 && gap <= 6, `a list's items stand ${gap} px apart`);
}

describe("the body without the editor", () => {
  test("the body drawn before the editor arrives, and in its place when its code fails to load, draws every node and mark as the editor does, hard breaks and checklist boxes included, element by element and box by box (M3C-OWNER-1, D-261202-35)", async () => {
    assert.deepEqual([...typesIn(everyShapeWith(crypto.randomUUID()))].sort(), [...Object.keys(editorSchema.nodes), ...Object.keys(editorSchema.marks)].sort(), "the body holds every node and mark of the schema");
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Every shape");
    // The live links need their rows and a target with a Status mark, so the body goes through the routes.
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    await pageRoute(dm, `/api/campaigns/${campaign.id}/pages/${mira.id}/properties`, { fields: { status: "dead" } });
    const image = await uploadedImage(dm, campaign.id, made.id);
    // The dead mention's row, its target gone and its label kept, as milestone 4c's run or a target deleted for good leaves
    // one: a mention with no row is refused, since a mention's words are the server's label (docs/design/m4-audiences.md, section 5.11).
    await db.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label) values ($1, $2, $3, 'body', null, 'Corin', 0, 5, 'Corin')", [made.id, LINKED.deadMention, campaign.id]);
    await pageRoute(dm, `/api/campaigns/${campaign.id}/pages/${made.id}/body`, { baseRev: 0, saveId: "e0e0e0e0-0000-4000-8000-000000000001", doc: everyShapeWith(image), newLinks: { [LINKED.mention]: mira.id, [LINKED.pageLink]: mira.id, [LINKED.inner]: mira.id } });
    const path = `/c/${campaign.id}/pages/${made.id}`;
    const context = await newContext(LAPTOP, dm);
    try {
      // The editor's code waits until the body drawn before it is read.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await context.route("**/assets/PageEditor-*", async (route) => {
        await held;
        await route.continue();
      });
      const page = await openPage(context, path);
      const region = page.getByRole("region", { name: "Page text" });
      await region.getByText("quoted item").waitFor();
      await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
      await shots.take(page, "m3c-body-before-editor-1280");
      const before = await drawnBody(page, '[role="region"][aria-label="Page text"]');
      const labels = await labelsDrawn(page, '[role="region"][aria-label="Page text"]');
      assert.ok(labels.length > 0, "the body holds a secret");
      release();
      await editorOf(page).getByText("quoted item").waitFor();
      await page.getByRole("button", { name: "Bold", exact: true }).waitFor();
      await shots.take(page, "m3c-body-editor-1280");
      const editor = await drawnBody(page, '[role="textbox"][aria-label="Page text"]');
      // The checklist's box shows in the editor itself: 18 px, with its border.
      const label = editor.tree.find((d) => d.tag === "ul" && d.attrs?.["data-type"] === "taskList")!.children![0]!.children![0]!;
      assert.match(label.style!, /\|\| "" \| 18px \| 18px \| 2px/, "the checklist's box shows");
      assert.ok(JSON.stringify(editor.tree).includes('"text":"then leave by the long road'), "the editor draws the line after the hard break");
      assert.equal(await editorOf(page).locator(".hoard-link-mark").count(), 1, "the page link's run, a mention inside it, draws its Status mark once");
      sameDrawing(before, editor, "the body before the editor arrives");
      assert.deepEqual(await labelsDrawn(page, '[role="textbox"][aria-label="Page text"]'), labels, "a secret's label keeps its place as it turns into a control");
      assertRhythm(editor);
      await clean(page);

      // A second tab only reads the page, so there the label is no control either.
      const reading = await openPage(context, path);
      await reading.getByText("This page is open for editing in another tab.").waitFor();
      await reading.locator(".hoard-editor").getByText("quoted item").waitFor();
      assert.deepEqual(await labelsDrawn(reading, ".hoard-editor"), labels, "a secret's label where the editor only reads");
      await reading.close();

      const failing = await newContext(LAPTOP, dm);
      try {
        await failing.route("**/assets/PageEditor-*", (route) => route.fulfill({ status: 404, body: "" }));
        // Not watched for console errors: React reports the error its boundary caught.
        const failed = await failing.newPage();
        await failed.goto(server.origin + path);
        await failed.getByText("The editor couldn't load, so this page shows read only. Reload to edit it.").waitFor();
        await failed.getByRole("region", { name: "Page text" }).getByText("quoted item").waitFor();
        await failed.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
        await shots.take(failed, "m3c-body-editor-failed-1280");
        // Nobody can tick a box there, so it draws as the editor does for somebody who only reads.
        await page.getByRole("region", { name: "Page text" }).evaluate((el) => (el as unknown as { setAttribute(name: string, value: string): void }).setAttribute("data-reads", ""));
        sameDrawing(await drawnBody(failed, '[role="region"][aria-label="Page text"]'), await drawnBody(page, ".hoard-editor"), "the body when the editor fails to load");
        assert.deepEqual(await labelsDrawn(failed, '[role="region"][aria-label="Page text"]'), labels, "a secret's label when the editor fails to load");
        assert.deepEqual(await violations(failed), []);
      } finally {
        await done(failing);
      }
    } finally {
      await done(context);
    }
  });
});

describe("a checklist's targets", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`a press just inside the top or the bottom of an item's line ticks that item alone, and the strip beside a nested list ticks nothing, at ${size.width} px (PS-04)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "session", "To prepare");
      const item = (text: string, ...more: unknown[]) => ({ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text }] }, ...more] });
      await pageRoute(dm, `/api/campaigns/${campaign.id}/pages/${made.id}/body`, {
        baseRev: 0,
        saveId: crypto.randomUUID(),
        doc: { type: "doc", content: [{ type: "taskList", content: [item("Draw the board"), item("Pick a song"), item("Light the lamps", { type: "taskList", content: [item("The long pier")] })] }] },
        newLinks: {},
      });
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        const boxes = editorOf(page).locator('ul[data-type="taskList"] input');
        await waitFor("the four boxes", async () => (await boxes.count()) === 4 || null);
        await page.getByRole("button", { name: "Add text" }).waitFor();
        await layoutOk(page, size, "checklist");
        assert.deepEqual(await checkOverlaps(page), []);
        const ticked = async () => (await Promise.all((await boxes.all()).map((b) => b.isChecked()))).flatMap((on, i) => (on ? [i] : []));
        const pressAt = async (x: number, y: number) => (size.phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
        const lineOf = async (text: string) => (await editorOf(page).locator("p", { hasText: text }).boundingBox())!;
        for (const [i, text] of ["Draw the board", "Pick a song"].entries()) {
          // A taller one makes the item so, by a part of a pixel, and what stands under the list is off by as much for each item.
          const box = (await editorOf(page).locator('ul[data-type="taskList"] li > label').nth(i).boundingBox())!;
          assert.ok(Math.abs(box.height - (await lineOf(text)).height) < 0.02, `the box of "${text}" is ${box.height} px tall`);
          for (const edge of ["top", "bottom"] as const) {
            const line = await lineOf(text);
            const target = (await boxes.nth(i).boundingBox())!;
            const x = target.x + target.width / 2;
            const y = edge === "top" ? line.y + 1.5 : line.y + line.height - 1.5;
            await pressAt(x, y);
            await waitFor(`the ${edge} of "${text}" ticking it`, async () => (await ticked()).join() === String(i) || null);
            await pressAt(x, y);
            await waitFor(`the ${edge} of "${text}" clearing it`, async () => (await ticked()).length === 0 || null);
          }
        }
        // Beside the nested item, under its parent's own box.
        const parent = (await boxes.nth(2).boundingBox())!;
        const nested = await lineOf("The long pier");
        await pressAt(parent.x + parent.width / 2, nested.y + nested.height / 2);
        await sleep(300);
        assert.deepEqual(await ticked(), []);
        await clean(page);
      } finally {
        await done(context);
      }
    });
  }
});

describe("a checklist somebody only reads", () => {
  test("is text: a small dim box, a check where the item is done, no control, and words that say so, before the editor arrives and after, while its writer has a yellow box with a check", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "session", "To prepare");
    const item = (text: string, checked: boolean) => ({ type: "taskItem", attrs: { checked }, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
    await pageRoute(dm, `/api/campaigns/${campaign.id}/pages/${made.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc: { type: "doc", content: [{ type: "taskList", content: [item("Draw the board", true), item("Pick a song", false)] }] }, newLinks: {} });
    const look = (page: Page, i: number, pseudo: string) => page.locator('ul[data-type="taskList"] li > label').nth(i).evaluate((el, which) => {
      const { content, backgroundColor, borderTopWidth, borderTopColor, width } = (globalThis as unknown as { getComputedStyle(e: unknown, pseudo: string): Record<string, string> }).getComputedStyle(el, which);
      return { content, backgroundColor, borderTopWidth, borderTopColor, width };
    }, pseudo);
    const YELLOW = "rgb(247, 223, 0)";
    const context = await newContext(LAPTOP, dm);
    try {
      const page = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      await page.getByRole("button", { name: "Add text" }).waitFor();
      assert.deepEqual(await look(page, 0, "::after"), { content: '""', backgroundColor: YELLOW, borderTopWidth: "2px", borderTopColor: YELLOW, width: "18px" });
      assert.equal((await look(page, 0, "::before")).content, '""', "the check");
      assert.equal((await look(page, 1, "::before")).content, "none", "and none on the item that is left");
      await layoutOk(page, LAPTOP, "checklist-written");

      // The trash shows the page to read alone. Its editor is held back once, so the body before it shows too.
      let arrive = (): void => undefined;
      const held = new Promise<void>((resolve) => (arrive = resolve));
      await context.route("**/assets/PageEditor-*", async (route) => {
        await held;
        await route.continue();
      });
      const cookie = { cookie: `hoard=${dm.cookie}`, origin: server.origin, [PAGE_SESSION_HEADER]: await sessionOf(dm) };
      assert.ok((await fetch(`${server.origin}/api/campaigns/${campaign.id}/pages/${made.id}`, { method: "DELETE", headers: cookie })).ok);
      const reader = await openPage(context, `/c/${campaign.id}/pages/${made.id}`);
      const region = reader.getByRole("region", { name: "Page text" });
      const read = async () => {
        await region.getByText("Pick a song", { exact: true }).waitFor();
        assert.match(await region.ariaSnapshot(), /listitem:\n\s+- text: "Done:"\n\s+- paragraph: Draw the board\n\s+- listitem:\n\s+- text: "Not done:"\n\s+- paragraph: Pick a song/);
        assert.equal(await reader.getByRole("checkbox").count(), 0);
        for (const i of [0, 1]) assert.deepEqual(await look(reader, i, "::after"), { content: '""', backgroundColor: "rgba(0, 0, 0, 0)", borderTopWidth: "1px", borderTopColor: "rgb(109, 107, 117)", width: "14px" });
        assert.equal((await look(reader, 0, "::before")).backgroundColor, "rgb(167, 165, 173)");
        assert.equal((await look(reader, 1, "::before")).content, "none");
      };
      await read();
      assert.equal(await reader.locator(".hoard-editor").count(), 0, "the editor is still on its way");
      arrive();
      await reader.locator(".hoard-editor").waitFor();
      await read();
      await layoutOk(reader, LAPTOP, "checklist-read");
    } finally {
      await done(context);
    }
  });
});

describe("the cursor beside an image", () => {
  test("the cursor before or after an image at either end of a text, or of a secret, moves nothing on the page (PS-03, SPACING-OPUS-2)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Two pictures");
    const image = { type: "image", attrs: { asset: await uploadedImage(dm, campaign.id, made.id), alt: "The harbor at dusk" } };
    const between = { type: "paragraph", content: [{ type: "text", text: "Between the two." }] };
    const secret = { type: "secret", attrs: { id: crypto.randomUUID() }, content: [image] };
    await pageRoute(dm, `/api/campaigns/${campaign.id}/pages/${made.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc: { type: "doc", content: [image, between, secret] }, newLinks: {} });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      const pictures = editorOf(page).locator(".hoard-image img");
      await pictures.nth(1).waitFor();
      await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
      // The text itself, each image, the secret, and what stands under the text, down the page.
      const places = async () => {
        const boxes = await Promise.all([editorOf(page), ...(await editorOf(page).locator(".hoard-image, .hoard-secret").all()), page.getByRole("button", { name: "Add text" })].map((l) => l.boundingBox()));
        const scrolled = await page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY);
        return boxes.map((b) => [Math.round(b!.y + scrolled), Math.round(b!.height)]);
      };
      const cursor = page.locator(".ProseMirror-gapcursor");
      // With the cursor in the words, so no image is selected and shows its controls.
      await editorOf(page).getByText("Between the two.").click();
      await editorOf(page).locator(".ProseMirror-selectednode").waitFor({ state: "detached" });
      const still = await places();
      assert.equal(still.length, 5);
      for (const [at, picture, key] of [
        ["before the first image", 0, "ArrowLeft"],
        ["before the secret's image", 1, "ArrowLeft"],
        ["after the secret's image", 1, "ArrowRight"],
      ] as const) {
        // From the words each time, since two clicks on one image in a row are a double click, which selects nothing.
        await editorOf(page).getByText("Between the two.").click();
        await cursor.waitFor({ state: "detached" });
        await pictures.nth(picture).click();
        await editorOf(page).locator(".ProseMirror-selectednode").waitFor();
        await page.keyboard.press(key);
        await cursor.waitFor({ state: "attached" });
        assert.deepEqual(await places(), still, at);
        if (at !== "before the first image") continue;
        // Nothing stands before the page's start, for Backspace to take.
        await page.keyboard.press("Backspace");
        await sleep(60);
        assert.deepEqual(await places(), still, "Backspace at the page's start");
      }
      await page.keyboard.press("ArrowRight");
      await waitFor("the cursor after the secret", async () => (await editorOf(page).locator(":scope > .ProseMirror-gapcursor:last-child").count()) === 1 || null);
      assert.deepEqual(await places(), still, "after the secret, at the text's end");
      await page.keyboard.press("Delete");
      await sleep(60);
      assert.deepEqual(await places(), still, "Delete at the page's end");
      await clean(page, consoles.at(-1));
    } finally {
      await done(context);
    }
  });
});

describe("narrow screens", () => {
  test("the editor with a body of every node lays out at every width with the table's menu open, and on a phone the bar rides above the keyboard clear of the cursor", async () => {
    const dm = await signedUpAccount(server, { displayName: "B".repeat(40) });
    const campaign = await newCampaign(server, dm, longCampaignName());
    const made = await newPage(dm, campaign.id, "lore", "Saltmere of the Drowned Bells and the Lanterns That Burn Beneath the Waves".slice(0, 80));
    await seedBody(made.id, EVERY_NODE);
    for (const size of [...WIDTHS, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await editorOf(page).getByText("The end.").waitFor();
        await page.getByRole("button", { name: "Add text" }).waitFor();
        await layoutOk(page, size, "editor");
        await editorOf(page).getByText("Harbormaster").click();
        await page.getByRole("group", { name: "Table" }).waitFor();
        await layoutOk(page, size, "editor-table");
        if (size.phone) {
          // The cursor at the end of the body, where the bar rides.
          await editorOf(page).getByText("The end.").click();
          await lineEnd(page.keyboard);
          await page.keyboard.press("Enter");
          await page.keyboard.type("/");
          await page.getByRole("listbox", { name: "Blocks" }).waitFor();
          await layoutOk(page, size, "slash-menu");
          await page.keyboard.press("Escape");
          const bar = await page.getByRole("toolbar", { name: "Formatting" }).boundingBox();
          const caret = await page.evaluate(() => {
            const sel = (globalThis as unknown as { getSelection(): { getRangeAt(i: number): { getBoundingClientRect(): { bottom: number; height: number } } } | null }).getSelection();
            const r = sel?.getRangeAt(0).getBoundingClientRect();
            return r ? { bottom: r.bottom, height: r.height } : null;
          });
          assert.ok(bar && caret, "the bar and the cursor are on the screen");
          assert.ok(bar.y + bar.height >= size.height - 2, "the bar sits at the bottom of the visual viewport");
          assert.ok(caret.bottom <= bar.y, `the bar does not cover the cursor (${caret.bottom} > ${bar.y})`);
        }
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });
});

/** A body longer than any window, so the page scrolls well past the bar. */
const LONG_BODY = {
  type: "doc",
  content: Array.from({ length: 120 }, (_, i) => ({ type: "paragraph", content: [{ type: "text", text: `Paragraph ${i + 1}. The docks smell of tar, and the lanterns burn low over the drowned bells.` }] })),
};

type Box = { top: number; bottom: number; left: number; right: number };

type Scroller = { scrollBy(x: number, y: number): void; scrollTo(x: number, y: number): void; scrollY: number };

/** The cursor's box and the bar's, as the window shows them. */
async function caretAndBar(page: Page): Promise<{ caret: Box; bar: Box }> {
  return page.evaluate(() => {
    type R = { top: number; bottom: number; left: number; right: number };
    const w = globalThis as unknown as { getSelection(): { getRangeAt(i: number): { getBoundingClientRect(): R } }; document: { querySelector(s: string): { getBoundingClientRect(): R } } };
    const box = (r: R) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
    return { caret: box(w.getSelection().getRangeAt(0).getBoundingClientRect()), bar: box(w.document.querySelector('[role="toolbar"][aria-label="Formatting"]').getBoundingClientRect()) };
  });
}

/** Every control of the bar that reaches past the bar or the window, and every part of it that scrolls its content sideways. */
async function barOverflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    type R = { left: number; right: number; top: number; bottom: number };
    type E = { tagName: string; scrollWidth: number; clientWidth: number; getAttribute(n: string): string | null; getBoundingClientRect(): R; querySelectorAll(s: string): ArrayLike<E> };
    const w = globalThis as unknown as { innerWidth: number; document: { querySelector(s: string): E } };
    const bar = w.document.querySelector('[role="toolbar"][aria-label="Formatting"]');
    const outer = bar.getBoundingClientRect();
    const problems: string[] = [];
    for (const el of Array.from(bar.querySelectorAll("button, select"))) {
      const r = el.getBoundingClientRect();
      const name = el.getAttribute("aria-label") ?? el.tagName;
      if (r.left < Math.max(0, outer.left) - 0.5 || r.right > Math.min(w.innerWidth, outer.right) + 0.5) problems.push(`${name} runs from ${Math.round(r.left)} to ${Math.round(r.right)}`);
    }
    for (const el of [bar, ...Array.from(bar.querySelectorAll("div"))]) if (el.scrollWidth > el.clientWidth + 1) problems.push(`a row holds ${el.scrollWidth} px in ${el.clientWidth} px`);
    return problems;
  });
}

describe("the bar in view", () => {
  test("the bar's buttons wrap rather than scroll sideways where two rows hold them, the bar stays at the window's top as a long page scrolls, a phone's text stays under the finger as the bar comes over the keyboard, and typing never leaves the cursor under the bar", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    await seedBody(made.id, LONG_BODY);
    for (const size of [WIDTHS[0], PHONE, WIDTHS[3], LAPTOP]) {
      // On the narrowest phone they would take three rows (D-261223-625).
      const scrolls = size === WIDTHS[0];
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        const text = editorOf(page);
        await text.getByText("Paragraph 120.").waitFor();
        // The text shows read only until the editor takes the page's lock, and the bar comes with the editing.
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        if (size.phone) {
          assert.equal(await bar.count(), 0, "a phone's bar comes with the cursor");
          const tapped = text.getByText("Paragraph 3.");
          const before = await tapped.boundingBox();
          await tapped.tap();
          await waitFor("the bar above the keyboard", async () => ((await bar.boundingBox())?.y ?? 0) > size.height / 2);
          const after = await tapped.boundingBox();
          await layoutOk(page, size, "bar-long-page");
          // A focus ring reaches 4 px past its button, and the window's edge would cut it.
          const rows = await Promise.all((await page.locator(BAR_ICONS).all()).map((l) => l.boundingBox()));
          assert.ok(rows.length > BAR_NAMES.length && rows.every((b) => b!.x >= 4 && (scrolls || b!.x + b!.width <= size.width - 4)), `the floating bar leaves room for a focus ring at ${size.width} px (PS-06): ${JSON.stringify(rows.map((b) => b!.x))}`);
          assert.ok(before && after && Math.abs(after.y - before.y) <= 1, `the tapped text stays put at ${size.width} px (${before?.y} then ${after?.y})`);
        } else {
          await bar.waitFor();
          await layoutOk(page, size, "bar-long-page");
          await page.evaluate(() => (globalThis as unknown as Scroller).scrollBy(0, 1200));
          await waitFor("the page scrolled", () => page.evaluate(() => (globalThis as unknown as Scroller).scrollY >= 1200));
          const stuck = await bar.boundingBox();
          assert.ok(stuck && Math.abs(stuck.y) <= 1, `the bar sticks to the window's top at ${size.width} px (${stuck?.y})`);
          await shots.take(page, `bar-scrolled-${size.width}`, { fullPage: false });
          await text.getByText("Paragraph 60.").click();
        }
        if (!scrolls) assert.deepEqual(await barOverflow(page), [], `the bar at ${size.width} px`);
        // The cursor at the end of a line, then the page scrolled so the bar covers that line.
        await text.getByText("Paragraph 60.").click();
        await lineEnd(page.keyboard);
        // The editor settles the selection the key moved before the page scrolls under it.
        await sleep(300);
        const at = await caretAndBar(page);
        const to = size.phone ? at.bar.top + 4 - (at.caret.bottom - at.caret.top) : at.bar.bottom - 24;
        await page.evaluate((dy) => (globalThis as unknown as Scroller).scrollBy(0, dy), at.caret.top - to);
        const covered = await caretAndBar(page);
        assert.ok(size.phone ? covered.caret.bottom > covered.bar.top : covered.caret.top < covered.bar.bottom, `the bar covers the cursor before typing at ${size.width} px: ${JSON.stringify({ at, covered })}`);
        await page.keyboard.type("x");
        await waitFor(`the cursor clear of the bar at ${size.width} px`, async () => {
          const now = await caretAndBar(page);
          return size.phone ? now.caret.bottom <= now.bar.top : now.caret.top >= now.bar.bottom;
        });
        await shots.take(page, `bar-cursor-clear-${size.width}`, { fullPage: false });
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });
});

describe("the bar's rows", () => {
  test("on a laptop a table's and a link's row come in under the icons, a double click on Table meets no other button, and a click into a table or a link leaves its line under the pointer", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    const cell = (type: "tableHeader" | "tableCell", text: string) => ({ type, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
    const table = { type: "table", content: [{ type: "tableRow", content: [cell("tableHeader", "Name"), cell("tableHeader", "Berth")] }, { type: "tableRow", content: [cell("tableCell", "Mira"), cell("tableCell", "Nine")] }] };
    const link = { type: "paragraph", content: [{ type: "text", text: "See " }, { type: "text", text: "the map", marks: [{ type: "link", attrs: { href: "https://example.com/map" } }] }, { type: "text", text: " first." }] };
    await seedBody(made.id, { type: "doc", content: [LONG_BODY.content[0], table, link, ...LONG_BODY.content.slice(1)] });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    const top = async (at: Locator) => (await at.boundingBox())!.y;
    try {
      const text = editorOf(page);
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await bar.waitFor();
      const menu = page.getByRole("group", { name: "Table" });
      const icons = page.locator('[role="toolbar"][aria-label="Formatting"] > div:has(> select)');
      await text.getByText("Paragraph 1.").click();
      // Into the table and out of it, then into the link, from the page's top and from further down.
      for (const from of [0, 60]) {
        for (const [what, row] of [["Mira", menu], ["the map", page.getByRole("button", { name: "Edit", exact: true })]] as const) {
          await page.evaluate((y) => (globalThis as unknown as Scroller).scrollTo(0, y), from);
          await sleep(100);
          const line = text.getByText(what, { exact: true });
          const before = await top(line);
          await line.click();
          await row.waitFor();
          await sleep(200);
          assert.ok(Math.abs((await top(line)) - before) <= 1, `${what} stays under the pointer from ${from} px (${before} then ${await top(line)})`);
          assert.ok((await row.boundingBox())!.y >= (await icons.boundingBox())!.y + (await icons.boundingBox())!.height, "the row stands under the icons");
          const out = text.getByText("Paragraph 4.");
          const there = await top(out);
          await out.click();
          await row.waitFor({ state: "detached" });
          await sleep(200);
          assert.ok(Math.abs((await top(out)) - there) <= 1, `the line clicked next stays too (${there} then ${await top(out)})`);
        }
      }
      // The icons keep their place while the row comes in, so the second click of a double click is the same button's.
      // The cursor at the text's top, so the new table is in sight and the page has no need to scroll to it.
      await page.evaluate(() => (globalThis as unknown as Scroller).scrollTo(0, 0));
      await text.getByText("Paragraph 1.").click();
      const button = page.getByRole("button", { name: "Table", exact: true });
      const rows = await text.locator("tr").count();
      const at = (await button.boundingBox())!;
      await page.mouse.dblclick(at.x + 22, at.y + 22, { delay: 40 });
      await menu.waitFor();
      await sleep(300);
      assert.deepEqual(await button.boundingBox(), at, "Table stays where it was clicked");
      // The second click may add a table of its own, and neither meets a button that changes one.
      const added = (await text.locator("table").count()) - 1;
      assert.ok(added === 1 || added === 2, `a table for a click (${added})`);
      assert.equal(await text.locator("tr").count(), rows + 3 * added, "each with every row it came with");
      await clean(page);
    } finally {
      await done(context);
    }
  });

  test("a phone's bar stands over the keyboard while the text or the bar's own field has the focus, and nowhere else", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    await seedBody(made.id, EVERY_NODE);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      const text = editorOf(page);
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      assert.equal(await bar.count(), 0);
      await text.getByText("The end.").tap();
      await bar.waitFor();
      await page.getByRole("button", { name: "Link", exact: true }).tap();
      const field = page.getByRole("combobox", { name: "Address or page" });
      await field.tap();
      await page.keyboard.type("https://example.com/tide");
      const [box, icons] = await Promise.all([field.boundingBox(), page.getByRole("button", { name: "Undo", exact: true }).boundingBox()]);
      assert.ok(box!.y + box!.height <= icons!.y, "the field stands over the icons, which stay at the window's foot");
      await page.keyboard.press("Escape");
      await waitFor("the text focused again", async () => (await editorFocused(page)) || null);
      await field.waitFor({ state: "detached" });
      await bar.waitFor();
      // Its select has the focus while a phone shows its choices.
      await page.getByRole("combobox", { name: "Text style" }).focus();
      await sleep(200);
      assert.equal(await bar.count(), 1);
      await page.getByRole("textbox", { name: "Title" }).tap();
      await bar.waitFor({ state: "detached" });
      await clean(page);
    } finally {
      await done(context);
    }
  });
});

describe("the bar at the text's end", () => {
  test("on a phone a tap on what stands above or under the text reaches it while the text has the cursor, at the page's end too, and nothing moves as the text loses it, with a table's rows in the bar or without", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const phones = WIDTHS.filter((w) => w.phone);
    for (const { size, table } of [...phones.map((size) => ({ size, table: false })), ...phones.map((size) => ({ size, table: true }))]) {
      const made = await newPage(dm, campaign.id, "person", "Mira Vell");
      const lantern = await newPage(dm, campaign.id, "item", "The Drowned Lantern");
      await pageRoute(dm, `/api/campaigns/${campaign.id}/pages/${lantern.id}/properties`, { fields: { held_by: [{ pageId: made.id }] } });
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        const text = editorOf(page);
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await text.tap();
        await waitFor("the bar above the keyboard", async () => ((await bar.boundingBox())?.y ?? 0) > size.height / 2);
        if (table) {
          // A table made now brings its rows into a bar that already stands over the keyboard.
          await page.getByRole("button", { name: "Table", exact: true }).tap();
          await page.getByRole("group", { name: "Table" }).waitFor();
        }
        // Scrolls by itself until the control stands clear of the bar, then taps where it is, as a finger does.
        const reaches = async (name: string, control: Locator, still: Locator | null, opens: Locator) => {
          const at = await waitFor(`${name} clear of the bar at ${size.width} px`, async () => {
            const [box, over] = [await control.boundingBox(), (await bar.boundingBox())!.y];
            if (box !== null && box.y > 0 && box.y + box.height < over) return box;
            await page.evaluate((dy) => (globalThis as unknown as Scroller).scrollBy(0, dy), (box?.y ?? 0) + (box?.height ?? 0) - over + 8);
            return null;
          }, 5_000);
          const before = still === null ? 0 : (await still.boundingBox())!.y;
          await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
          await opens.waitFor({ timeout: 5_000 });
          await bar.waitFor({ state: "detached" });
          const after = still === null ? 0 : (await still.boundingBox())!.y;
          assert.ok(Math.abs(after - before) <= 1, `nothing moved under the tap on ${name} at ${size.width} px (${before} then ${after})`);
        };
        const linked = page.getByRole("link", { name: "The Drowned Lantern" });
        await linked.waitFor();
        const details = page.getByRole("button", { name: /^Details/ });
        await reaches("Details", details, details, page.getByRole("button", { name: "Add Status", exact: true }));
        await details.tap();
        await text.locator("p").last().tap();
        await bar.waitFor();
        // The last thing on the page, whose own page then takes this one's place.
        await reaches("the page that links here", linked, null, page.locator("article").getByText("Item", { exact: true }).first());
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });

  test("the bar leaves the window with the end of the text, so a tap on Add text or Add a secret reaches it wherever the page is scrolled", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "person", "Mira Vell");
    await seedBody(made.id, LONG_BODY);
    for (const size of [...WIDTHS, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await editorOf(page).getByText("Paragraph 120.").waitFor();
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await page.getByRole("button", { name: "Add a secret" }).waitFor();
        // What stands at each button's middle, at every other pixel the page scrolls as the row goes out at the window's top.
        const { met, seen, scrolled } = await page.evaluate(() => {
          type El = { textContent: string; contains(o: unknown): boolean; getBoundingClientRect(): { top: number; left: number; width: number; height: number } };
          const w = globalThis as unknown as Scroller & { document: { body: { style: { paddingBottom: string } }; querySelectorAll(s: string): ArrayLike<El>; elementFromPoint(x: number, y: number): El | null } };
          // Room to scroll the row past the window's top, which a page with nothing under its text has not. Set on the
          // element, since the app's Content Security Policy refuses a style sheet of the test's own.
          w.document.body.style.paddingBottom = "200vh";
          const buttons = Array.from(w.document.querySelectorAll("button")).filter((b) => b.textContent === "Add text" || b.textContent === "Add a secret");
          const start = Math.round(w.scrollY + Math.min(...buttons.map((b) => b.getBoundingClientRect().top))) - 300;
          const met: string[] = [];
          const scrolled = { wanted: start + 400, reached: 0 };
          let seen = 0;
          for (let y = start; y <= scrolled.wanted; y += 2) {
            w.scrollTo(0, y);
            scrolled.reached = w.scrollY;
            for (const b of buttons) {
              const box = b.getBoundingClientRect();
              const middle = box.top + box.height / 2;
              if (middle < 0) continue;
              seen++;
              if (!b.contains(w.document.elementFromPoint(box.left + box.width / 2, middle))) met.push(`${b.textContent} at ${Math.round(middle)} px`);
            }
          }
          return { met, seen, scrolled };
        });
        assert.equal(scrolled.reached, scrolled.wanted, `the page scrolled over the whole range at ${size.width} px`);
        assert.ok(seen > 200, `both buttons went up the window at ${size.width} px (${seen})`);
        assert.deepEqual(met, [], `at ${size.width} px`);
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });
});

/** The bar's buttons, by their names, in Appendix G's words and order. */
const BAR_NAMES = ["Undo", "Redo", "Bold", "Italic", "Bulleted list", "Numbered list", "Checklist", "Quote", "Link", "Make secret", "Table", "Image", "Divider"];

/** The bar's own controls, without the row of a link or a table. */
const BAR_ICONS = '[role="toolbar"][aria-label="Formatting"] > div:has(> select) > :is(button, select)';

type Rect = { x: number; y: number; width: number; height: number };

function overlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;
}

/** Whether the editor's text box still has the focus. */
async function editorFocused(page: Page): Promise<boolean> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { classList: { contains(c: string): boolean } } | null } }).document.activeElement?.classList.contains("hoard-editor") ?? false);
}

/** Each bar button's icon, how far its box's middle sits from the button's, and its drawing's middle in the icon's 24 unit box. */
async function iconAlignment(page: Page): Promise<Array<{ name: string; text: string; icons: number; dx: number; dy: number; inkX: number; inkY: number }>> {
  return page.evaluate(() => {
    type R = { x: number; y: number; width: number; height: number };
    type Svg = { getBoundingClientRect(): R; getBBox(): R };
    type B = { getAttribute(n: string): string | null; textContent: string | null; getBoundingClientRect(): R; querySelectorAll(s: string): ArrayLike<Svg> };
    const bar = (globalThis as unknown as { document: { querySelector(s: string): { querySelectorAll(s: string): ArrayLike<B> } } }).document.querySelector('[role="toolbar"][aria-label="Formatting"]');
    return Array.from(bar.querySelectorAll(":scope > div:has(> select) > button")).map((b) => {
      const svgs = Array.from(b.querySelectorAll("svg"));
      const r = b.getBoundingClientRect();
      const svg = svgs[0];
      const i = svg ? svg.getBoundingClientRect() : r;
      const ink = svg ? svg.getBBox() : { x: 0, y: 0, width: 24, height: 24 };
      const round = (n: number) => Math.round(n * 100) / 100;
      return { name: b.getAttribute("aria-label") ?? "", text: (b.textContent ?? "").trim(), icons: svgs.length, dx: round(i.x + i.width / 2 - (r.x + r.width / 2)), dy: round(i.y + i.height / 2 - (r.y + r.height / 2)), inkX: round(ink.x + ink.width / 2), inkY: round(ink.y + ink.height / 2) };
    });
  });
}

describe("the bar's icons and their names", () => {
  test("on a laptop each button is its icon alone, centered, named in Appendix G's words, and shows its name on hover and on keyboard focus, never taking the focus from the text", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    await seedBody(made.id, EVERY_NODE);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      await editorOf(page).getByText("The end.").waitFor();
      // The bar comes once the editor takes the page's lock, after the text shows read only.
      await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
      await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
      const icons = await iconAlignment(page);
      console.error(`e2e bar icons at ${LAPTOP.width} px: ${JSON.stringify(icons)}`);
      assert.deepEqual(
        icons.map((b) => b.name),
        BAR_NAMES,
      );
      for (const b of icons) {
        assert.equal(b.text, "", `${b.name} shows no words`);
        assert.equal(b.icons, 1, `${b.name} shows one icon`);
        assert.ok(Math.abs(b.dx) <= 0.5 && Math.abs(b.dy) <= 0.5, `${b.name}'s icon sits in the middle of its button (${b.dx}, ${b.dy})`);
        assert.ok(Math.abs(b.inkX - 12) <= 1 && Math.abs(b.inkY - 12) <= 1, `${b.name}'s drawing is centered in its box (${b.inkX}, ${b.inkY})`);
      }
      for (const name of BAR_NAMES) assert.equal(await page.getByRole("button", { name, exact: true }).count(), 1, name);
      const tip = page.getByRole("tooltip");

      await editorOf(page).getByText("The end.").click();
      // A pointer passing along the bar shows nothing.
      const italic = page.getByRole("button", { name: "Italic", exact: true });
      const italicBox = await italic.boundingBox();
      assert.ok(italicBox);
      await page.mouse.move(italicBox.x + 20, italicBox.y + 20);
      await sleep(200);
      await page.mouse.move(italicBox.x + 20, italicBox.y - 200);
      await sleep(700);
      assert.equal(await tip.count(), 0, "a pass shows no name");
      // Undo with nothing to undo still names itself, and does nothing.
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      assert.equal(await undo.getAttribute("aria-disabled"), "true");
      await undo.hover();
      await tip.waitFor();
      assert.equal(await tip.textContent(), "Undo");
      // Playwright waits for a button to be enabled before it clicks, and aria-disabled counts, so this click is forced.
      await undo.click({ force: true });
      assert.equal(await editorOf(page).getByText("The end.").count(), 1);
      // Make secret says what it is missing, after its name and as its description.
      const make = page.getByRole("button", { name: "Make secret", exact: true });
      assert.equal(await make.getAttribute("aria-disabled"), "true");
      await make.hover();
      await tip.filter({ hasText: "Make secret. Select some text first." }).waitFor();
      assert.equal(await page.locator(`[id="${await make.getAttribute("aria-describedby")}"]`).textContent(), "Select some text first.");
      // Enter and Space on a focused Undo or Redo with nothing to take back do nothing, so the focus stays on the button.
      const before = await editorOf(page).innerHTML();
      for (const name of ["Undo", "Redo"]) {
        const button = page.getByRole("button", { name, exact: true });
        assert.equal(await button.getAttribute("aria-disabled"), "true");
        await button.focus();
        for (const key of ["Enter", "Space"]) {
          await page.keyboard.press(key);
          await sleep(100);
          assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label")), name, `${key} on ${name} does nothing`);
        }
      }
      assert.equal(await editorOf(page).innerHTML(), before, "the text did not change");
      await page.keyboard.press("Escape");
      await editorOf(page).getByText("The end.").click();
      // A hover that stays shows the name, beside the button and never over it, and the text keeps the focus.
      const bold = page.getByRole("button", { name: "Bold", exact: true });
      await bold.hover();
      await tip.waitFor();
      assert.equal(await tip.textContent(), "Bold");
      const boldBox = await bold.boundingBox();
      const tipBox = await tip.boundingBox();
      assert.ok(boldBox && tipBox && !overlap(boldBox, tipBox), "the name does not cover its button");
      assert.equal(await editorFocused(page), true, "the text keeps the focus");
      await shots.take(page, "bar-hover-1280", { fullPage: false });
      // A click still works and puts the name away.
      await bold.click();
      assert.equal(await bold.getAttribute("aria-pressed"), "true");
      assert.equal(await tip.count(), 0, "a click puts the name away");
      assert.equal(await edgeOf(bold), CREST, "one that is on wears the ring of what is picked");
      await page.mouse.move(0, 0);
      // Keyboard focus shows the name, and Escape puts it away.
      await page.keyboard.press("Shift+Tab");
      await tip.waitFor();
      assert.equal(await tip.textContent(), "Divider");
      await shots.take(page, "bar-focus-1280", { fullPage: false });
      await page.keyboard.press("Escape");
      await tip.waitFor({ state: "detached" });
      await clean(page);
    } finally {
      await done(context);
    }
  });

  for (const [size, rows] of [
    [{ width: 1440, height: 900, phone: false }, 1],
    [PHONE, 2],
  ] as const) {
    test(`a DM's bar takes ${rows === 1 ? "one row" : "two rows"} at ${size.width} px, and selecting text changes neither its buttons nor where the text stands (SPACING-OPUS-1)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Saltmere");
      await seedBody(made.id, EVERY_NODE);
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
        const text = editorOf(page).getByText("The end.");
        // The buttons in the bar's rows, top to bottom, and the text's place down the page.
        const read = async () => {
          const boxes = await Promise.all((await page.locator(BAR_ICONS).all()).map((l) => l.boundingBox()));
          const scrolled = await page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY);
          const tops = boxes.map((b) => Math.round(b!.y));
          return { rows: new Set(tops).size, buttons: boxes.length, text: Math.round((await text.boundingBox())!.y + scrolled) };
        };
        if (!size.phone) assert.equal((await read()).rows, rows, "at rest");
        const secret = page.getByRole("button", { name: "Make secret", exact: true });
        // The cursor alone first, which brings a phone's bar.
        if (size.phone) await text.tap();
        else await text.click();
        await waitFor("the editor to take the focus", async () => (await editorFocused(page)) || null);
        assert.equal(await secret.getAttribute("aria-disabled"), "true", "nothing is selected");
        const still = await read();
        assert.deepEqual({ rows: still.rows, buttons: still.buttons }, { rows, buttons: BAR_NAMES.length + 1 });
        for (let i = 0; i < 2; i++) await page.keyboard.press("Shift+ArrowLeft");
        await waitFor("Make secret for the selected text", async () => (await secret.getAttribute("aria-disabled")) !== "true" || null);
        assert.deepEqual(await read(), still);
        await clean(page);
      } finally {
        await done(context);
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`the text style's words stay whole when a reader enlarges the letters alone, at ${size.width} px (PS-05)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const made = await newPage(dm, campaign.id, "lore", "Saltmere");
      await seedBody(made.id, EVERY_NODE);
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        const style = page.getByRole("combobox", { name: "Text style" });
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        if (size.phone) await editorOf(page).getByText("The end.").tap();
        await style.waitFor();
        await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
        /** The room the select leaves its words beside the width of its longest, with its letters `scale` times as large. */
        const room = (scale: number) =>
          style.evaluate((el, by) => {
            type Style = { fontSize: string; fontWeight: string; fontFamily: string; paddingLeft: string; paddingRight: string };
            const w = globalThis as unknown as { getComputedStyle(e: unknown): Style; document: { createElement(t: string): { getContext(k: string): { font: string; measureText(t: string): { width: number } } } } };
            const select = el as unknown as { style: { fontSize: string }; clientWidth: number };
            select.style.fontSize = `${Number.parseFloat(w.getComputedStyle(el).fontSize) * by}px`;
            const drawn = w.getComputedStyle(el);
            const ink = w.document.createElement("canvas").getContext("2d");
            ink.font = `${drawn.fontWeight} ${drawn.fontSize} ${drawn.fontFamily}`;
            return { words: ink.measureText("Heading 3").width, room: select.clientWidth - Number.parseFloat(drawn.paddingLeft) - Number.parseFloat(drawn.paddingRight) };
          }, scale);
        for (const scale of [1, 1.3, 2 / 1.3]) {
          const got = await room(scale);
          assert.ok(got.words <= got.room + 0.5, `the longest style fits: ${JSON.stringify(got)}`);
        }
        // Beside letters twice as large the icons of a phone would take three rows, so they are one that scrolls (D-261223-625).
        await waitFor(`the bar laid out anew at ${size.width} px`, async () => (await style.evaluate((el) => (el as unknown as { parentElement: { hasAttribute(name: string): boolean } }).parentElement.hasAttribute("data-scrolls-sideways"))) === size.phone || null);
        if (!size.phone) assert.deepEqual(await barOverflow(page), [], "and the bar wraps");
        await clean(page);
      } finally {
        await done(context);
      }
    });
  }

  test("on a phone a long press shows a button's name level with it inside the bar, never over the text being written, and is not a tap, while a tap still runs the button and the text keeps the focus", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newPage(dm, campaign.id, "lore", "Saltmere");
    await seedBody(made.id, EVERY_NODE);
    for (const size of [WIDTHS[0], PHONE]) {
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        // A tap on the text puts the cursor there only once the editor takes the page's lock, which **Add text** shows.
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
        await editorOf(page).getByText("The end.").tap();
        await waitFor("the bar above the keyboard", async () => ((await bar.boundingBox())?.y ?? 0) > size.height / 2);
        const icons = await iconAlignment(page);
        console.error(`e2e bar icons at ${size.width} px: ${JSON.stringify(icons)}`);
        for (const b of icons) assert.ok(Math.abs(b.dx) <= 0.5 && Math.abs(b.dy) <= 0.5, `${b.name}'s icon sits in the middle of its button at ${size.width} px (${b.dx}, ${b.dy})`);
        const cdp = await context.newCDPSession(page);
        const tip = page.getByRole("tooltip");
        for (const name of ["Bold", "Divider"]) {
          const button = page.getByRole("button", { name, exact: true });
          await button.scrollIntoViewIfNeeded();
          const box = await button.boundingBox();
          assert.ok(box);
          const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
          await tip.waitFor();
          assert.equal(await tip.textContent(), name);
          // Android opens its menu at its own long-press time, which the button refuses, so the name stays.
          const refused = await button.evaluate((el) => {
            const w = globalThis as unknown as { MouseEvent: new (type: string, init: object) => { defaultPrevented: boolean } };
            const menu = new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
            (el as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(menu);
            return menu.defaultPrevented;
          });
          assert.equal(refused, true, `${name} refuses the system's menu`);
          assert.equal(await tip.count(), 1, "the name stays through it");
          const tipBox = await tip.boundingBox();
          const where = await caretAndBar(page);
          assert.ok(tipBox, "the name shows");
          assert.ok(tipBox.y >= box.y - 0.5 && tipBox.y + tipBox.height <= box.y + box.height + 0.5, `${name}'s name stays level with its button at ${size.width} px`);
          assert.ok(tipBox.y >= where.bar.top - 0.5, `${name}'s name stays inside the bar, off the text above it, at ${size.width} px`);
          assert.ok(!overlap(box, tipBox), `${name}'s name does not cover its button at ${size.width} px`);
          assert.ok(tipBox.x >= 7.5 && tipBox.x + tipBox.width <= size.width - 7.5, `${name}'s name stays inside the window at ${size.width} px`);
          await shots.take(page, `bar-long-press-${name.toLowerCase()}-${size.width}`, { fullPage: false });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await sleep(300);
          assert.equal(await tip.count(), 1, "the name stays up a moment after the finger lifts");
          assert.equal(await editorFocused(page), true, "the text keeps the focus");
          await tip.waitFor({ state: "detached" });
        }
        assert.equal(await page.getByRole("button", { name: "Bold", exact: true }).getAttribute("aria-pressed"), "false", "a long press on Bold is not a tap");
        assert.equal(await editorOf(page).locator("hr").count(), 1, "nor one on Divider");
        await page.getByRole("button", { name: "Bold", exact: true }).tap();
        await waitFor("Bold on", async () => (await page.getByRole("button", { name: "Bold", exact: true }).getAttribute("aria-pressed")) === "true");
        assert.equal(await tip.count(), 0, "a tap shows no name");
        assert.equal(await editorFocused(page), true);
        await clean(page);
      } finally {
        await done(context);
      }
    }
  });
});

describe("the pages' protections", () => {
  test("the bundle holds one prosemirror-view, so one ProseMirrorClipboard policy", () => {
    const assets = path.join(ROOT, "dist", "assets");
    const made = readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .reduce((n, f) => n + (readFileSync(path.join(assets, f), "utf8").match(/createPolicy\(\s*[`"']ProseMirrorClipboard[`"']/g) ?? []).length, 0);
    assert.equal(made, 1);
  });

  test("no page met a Content Security Policy violation, and none logged an error or a warning", async () => {
    assert.ok(watched.length > 10, "the suite watched its pages");
    assert.deepEqual(seenViolations, []);
    for (const watch of consoles) {
      assert.deepEqual(
        watch.errors.filter((e) => !e.includes("Failed to load resource")),
        [],
      );
      assert.deepEqual(watch.warnings, []);
    }
  });
});

