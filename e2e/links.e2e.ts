import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, sleep, startServer, tapTwice, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Links in the browser (docs/design/m3-pages.md, sections 5.7 and 5.8, and
 * section 12's rows as far as commit 5 reaches: Menu and stubs, Links,
 * Linked from, Types and fields, Flows end to end and Narrow screens for
 * links). A DM links pages with `@` and `[[`, across a space and closed by
 * `]]`, makes a stub from the create row and sees its link follow a
 * rename, links typed words through the link field, picks a pages field's
 * page from the menu limited to its types, reads Linked from with the
 * sentence around each link and a hover preview. A Player's menu names
 * only their own pages. A link the server refuses turns into plain text
 * with a line, a link to a page gone reads as its text, and a copied
 * mention pastes as a new handle. A page that reads only previews each
 * link as the keyboard focuses it. Every page records each
 * `securitypolicyviolation` and console error, and the last test fails on
 * any.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const NARROW: Size = { width: 320, height: 640, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];
const watched: Page[] = [];
const seenViolations: string[] = [];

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

const RECORD_VIOLATIONS = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI + " " + (e.sample || "")));
`;

async function open(size: Size, path: string, account: TestAccount, opts: { noLocks?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
  // A browser without Web Locks opens every page read only.
  if (opts.noLocks) await context.addInitScript("Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true });");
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

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m3e-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) {
    // A link inside a sentence is as tall as its line, as WCAG 2.5.8 allows for inline links.
    const inline = await page.locator(".hoard-editor a, .hoard-body a").allTextContents();
    const small = (await checkTargets(page)).filter((p) => !inline.some((text) => p.startsWith(`<a> "${text.trim().slice(0, 40)}"`)));
    assert.deepEqual(small, [], `${name} at ${size.width} px`);
  }
}

async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function api(account: TestAccount, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${server.origin}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

async function setProps(account: TestAccount, campaignId: string, pageId: string, body: unknown): Promise<void> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/properties`, body);
  if (res.status !== 200) throw new Error(`properties answered ${res.status}: ${await res.text()}`);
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

/** The page's link rows, read as the owner: each handle with its part, target and sentence. */
async function linkRows(pageId: string): Promise<Array<{ id: string; part: string; target: string | null; sentence: string; detached: boolean }>> {
  const { rows } = await db.query<{ id: string; source_part: string; target_page_id: string | null; sentence: string; detached: boolean }>(
    "select id, source_part, target_page_id, sentence, detached_at is not null as detached from page_links where source_page_id = $1 order by sentence, id",
    [pageId],
  );
  return rows.map((r) => ({ id: r.id, part: r.source_part, target: r.target_page_id, sentence: r.sentence, detached: r.detached }));
}

async function storedBody(pageId: string): Promise<string> {
  const { rows } = await db.query<{ body: unknown }>("select body from pages where id = $1", [pageId]);
  return JSON.stringify(rows[0]?.body);
}

type Dom = { DataTransfer: new () => { setData(type: string, data: string): void; getData(type: string): string }; ClipboardEvent: new (type: string, init: object) => unknown };
type El = { dispatchEvent(e: unknown): boolean };

/** A copy as the browser delivers one, with what the editor put on the clipboard. */
async function copy(page: Page): Promise<string> {
  return editorOf(page).evaluate((el) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer();
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }));
    return dt.getData("text/html");
  });
}

async function paste(page: Page, html: string): Promise<void> {
  await editorOf(page).evaluate((el, h) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer();
    dt.setData("text/html", h);
    dt.setData("text/plain", "pasted");
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, html);
}

/** Types at the end of the body, as a writer adding a line does, once the editor is writable. */
async function typeAtEnd(page: Page, text: string): Promise<void> {
  // The text shows read only until the editor takes the page's lock, and a focus or a key before then reaches nothing.
  await editorReady(page);
  // Focus, not a click: a click on the body could land on a link and open its page.
  await editorOf(page).focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

const menu = (page: Page) => page.getByRole("listbox", { name: "Pages" });
/** The pages that link here: in the panel on a wide window, and after the text on a narrower one. */
const linkedFrom = (page: Page, size: Size) => page.getByRole("complementary", { name: size.width < 1024 ? "Linked from" : "Properties" });

const focusedName = (page: Page): Promise<string | null | undefined> => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label"));

/** Waits for the editor's chunk and the page's lock, as a writer sees the page once it has loaded. */
async function editorReady(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

describe("links, mentions and stubs", () => {
  test("a DM links pages with @ and [[, across a space and closed by ]], makes a stub from the create row, and sees the link follow a rename", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    await setProps(dm, campaign.id, mira.id, { otherNames: ["Harbormaster"], otherNamesBase: [], fields: { status: "dead" } });
    const aldric = await newPage(dm, campaign.id, "person", "Ser Aldríc of Vel");
    await newPage(dm, campaign.id, "place", "Saltmere");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      await editorReady(page);
      await typeAtEnd(page, "Ask @mir");
      await menu(page).getByRole("option", { name: /Mira Vell/ }).waitFor();
      // The text names the open menu and its highlighted row, as a combobox's field would (B5-OPUS-10).
      assert.equal(await editorOf(page).getAttribute("aria-controls"), "page-menu");
      assert.equal(await editorOf(page).getAttribute("aria-activedescendant"), "page-menu-0");
      await layoutOk(page, PHONE, "menu");
      await page.keyboard.press("Enter");
      const miraLink = editorOf(page).locator("a.hoard-mention-link", { hasText: "Mira Vell" });
      await miraLink.waitFor();
      assert.equal(await miraLink.getAttribute("data-mark"), "dead");
      assert.equal(await editorOf(page).getByRole("link", { name: "Mira Vell , dead", exact: true }).count(), 1, "read out with her Status after her name");
      // An Other name finds its page, shown as "also Harbormaster".
      await page.keyboard.type("and @harbor");
      await menu(page).getByText("also Harbormaster").waitFor();
      await page.keyboard.press("Escape");
      for (let i = 0; i < "@harbor".length; i++) await page.keyboard.press("Backspace");
      // The menu stays open across a space.
      await page.keyboard.type("then @Ser Ald");
      await menu(page).getByRole("option", { name: /Ser Aldríc of Vel/ }).waitFor();
      await page.keyboard.press("Enter");
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Ser Aldríc of Vel" }).waitFor();
      // `[[` closes at `]]`, and its text stays as typed.
      await page.keyboard.type("near [[Salt");
      await menu(page).getByRole("option", { name: /Saltmere/ }).waitFor();
      await page.keyboard.type("]]");
      await waitFor("the menu closed", async () => (await menu(page).count()) === 0);
      await editorOf(page).getByText("[[Salt]]").waitFor();
      // A name with no page offers the create row, with its audience and a type to pick.
      await page.keyboard.type(" with @Corin");
      const create = menu(page).getByRole("option", { name: /Create Person "Corin"/ });
      await create.waitFor();
      await create.getByText("Only you").waitFor();
      await layoutOk(page, PHONE, "create-row");
      await page.getByRole("combobox", { name: "Type of the new page" }).selectOption("character");
      await menu(page).getByRole("option", { name: /Create Character "Corin"/ }).click();
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Corin" }).waitFor();
      await saved(page);
      const { rows: made } = await db.query<{ id: string; type: string; audience: string }>("select id, type, audience from pages where campaign_id = $1 and title = 'Corin'", [campaign.id]);
      assert.deepEqual(made.map((r) => [r.type, r.audience]), [["character", "dms"]], "a DM's stub is only you, of the type picked");
      const rows = await linkRows(notes.id);
      assert.deepEqual(rows.map((r) => r.target).sort(), [mira.id, aldric.id, made[0]!.id].sort(), "each mention's row names its target");
      const body = await storedBody(notes.id);
      for (const id of [mira.id, aldric.id, made[0]!.id]) assert.equal(body.includes(id), false, "the body holds handles, never a page's ID");
      assert.ok(rows.every((r) => !r.detached && r.sentence.includes("Ask")), "each with the sentence around it");
      // A rename shows wherever the stub is linked, while the text typed for the link stays as typed.
      await setProps(dm, campaign.id, made[0]!.id, { title: "Corin Ashgrove" });
      await page.reload();
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Corin Ashgrove" }).waitFor();
      assert.ok((await storedBody(notes.id)).includes('"text":"Corin"'));
      // The type picker starts at the type made last on this device.
      await typeAtEnd(page, " and @Davin");
      await menu(page).getByRole("option", { name: /Create Character "Davin"/ }).waitFor();
      await page.keyboard.press("Escape");
    } finally {
      await done(context);
    }
    // A laptop previews a link's page as the pointer rests on it.
    const laptop = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      const link = editorOf(laptop.page).locator("a.hoard-mention-link", { hasText: "Mira Vell" });
      await link.hover();
      const card = laptop.page.getByRole("tooltip");
      await card.getByText("Also Harbormaster").waitFor();
      await card.getByText("Nothing written yet.").waitFor();
      await card.getByText("Person").waitFor();
      await layoutOk(laptop.page, LAPTOP, "preview");
      await laptop.page.mouse.move(0, 0);
      await waitFor("the card closed", async () => (await card.count()) === 0);
      // A click opens the page in the app.
      await link.click();
      await laptop.page.waitForURL(`**/pages/${mira.id}`);
      await laptop.page.getByRole("heading", { name: "Mira Vell" }).or(laptop.page.getByRole("textbox", { name: "Title" })).first().waitFor();
    } finally {
      await done(laptop.context);
    }
  });

  test("Bold over a line holding a name and a line break bolds its text alone, shows pressed, and a second press takes it off, so no stored mention or line break holds a mark (D-261225-27)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await newPage(dm, campaign.id, "person", "Mira Vell");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      await editorReady(page);
      await typeAtEnd(page, "Ask @mir");
      await menu(page).getByRole("option", { name: /Mira Vell/ }).waitFor();
      await page.keyboard.press("Enter");
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Mira Vell" }).waitFor();
      // The mention leaves a space after the name.
      await page.keyboard.type("at dusk");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("then home");
      await page.keyboard.press("ControlOrMeta+a");
      const bold = page.getByRole("button", { name: "Bold", exact: true });
      await bold.click();
      await editorOf(page).locator("strong", { hasText: "then home" }).waitFor();
      assert.equal(await bold.getAttribute("aria-pressed"), "true", "the line reads as bold");
      assert.equal(await editorOf(page).locator("strong a.hoard-mention-link, strong br").count(), 0, "neither the name nor the line break holds the bold");
      await saved(page);
      const inline = (JSON.parse(await storedBody(notes.id)) as { content: Array<{ content: Array<{ type: string; text?: string; marks?: unknown[] }> }> }).content[0]!.content;
      assert.deepEqual(inline.map((n) => [n.text ?? n.type, (n.marks ?? []).length]), [["Ask ", 1], ["pageMention", 0], [" at dusk", 1], ["hardBreak", 0], ["then home", 1]], "the text holds the bold, the name and the line break none");
      await bold.click();
      await waitFor("the bold to go from the whole line", async () => (await editorOf(page).locator("strong").count()) === 0);
      assert.equal(await bold.getAttribute("aria-pressed"), "false");
      await saved(page);
      assert.equal((await storedBody(notes.id)).includes('"type":"bold"'), false, "and from the stored body");
    } finally {
      await done(context);
    }
  });

  test("what is typed beside a name or a line break in a link belongs to it, in a page link and an outside one, with the link's row and Remove link there, and typing at its two ends stays outside", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const port = await newPage(dm, campaign.id, "place", "Port Ash");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const [over, first, second] = ["0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", "a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d", "b8c9d0e1-f2a3-4b4c-9d5e-6f7a8b9c0d1e"];
    const plain = (text: string) => ({ type: "text", text });
    const linked = (text: string) => ({ ...plain(text), marks: [{ type: "pageLink", attrs: { link: over } }] });
    const outside = (text: string) => ({ ...plain(text), marks: [{ type: "link", attrs: { href: "https://example.com/gate" } }] });
    const name = (link: string) => ({ type: "pageMention", attrs: { link, text: "Port Ash" } });
    const content = [
      { type: "paragraph", content: [plain("At "), linked("the old"), name(first), { type: "hardBreak" }, linked("gate"), plain(", at dusk")] },
      { type: "paragraph", content: [plain("See "), outside("the old"), name(second), outside("gate"), plain(" too")] },
    ];
    const stored = await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${notes.id}/body`, { baseRev: 0, saveId: "e0e0e0e0-0000-4000-8000-000000000003", doc: { type: "doc", content }, newLinks: { [over]: mira.id, [first]: port.id, [second]: port.id } });
    assert.equal(stored.status, 200);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    const words = () => editorOf(page).locator(`a.hoard-page-link[data-hoard-page="${mira.id}"]`).allTextContents();
    const outer = () => editorOf(page).locator('a[href="https://example.com/gate"]').allTextContents();
    const row = page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name: "Remove link", exact: true });
    /** The cursor set to a place in a paragraph, a name and a line break counting as one. Not by a click and keys, which the editor hears of only after a moment. */
    const cursor = (paragraph: 0 | 1, place: number) =>
      editorOf(page).evaluate(
        (el, [nth, at]) => {
          const { editor } = el as unknown as { editor: { state: { doc: { child: (i: number) => { nodeSize: number } } }; commands: { setTextSelection: (pos: number) => void } } };
          editor.commands.setTextSelection((nth === 0 ? 0 : editor.state.doc.child(0).nodeSize) + 1 + at);
        },
        [paragraph, place] as const,
      );
    try {
      await editorReady(page);
      await editorOf(page).focus();
      for (const [place, typed, expected] of [
        [10, " a ", ["the old a ", "gate"]],
        [14, "b ", ["the old a ", "b ", "gate"]],
        [17, "c ", ["the old a ", "b ", "c gate"]],
      ] as const) {
        await cursor(0, place);
        await row.waitFor();
        await page.keyboard.type(typed);
        await waitFor(`"${typed}" in the page link`, async () => JSON.stringify(await words()) === JSON.stringify(expected));
        assert.equal(await row.count(), 1, "the link's row stays");
      }
      for (const place of [23, 3]) {
        await cursor(0, place);
        await row.waitFor({ state: "detached" });
        await page.keyboard.type("x");
      }
      for (const [place, typed, expected] of [
        [11, " a ", ["the old a ", "gate"]],
        [15, "b ", ["the old a ", "b gate"]],
      ] as const) {
        await cursor(1, place);
        await row.waitFor();
        await page.keyboard.type(typed);
        await waitFor(`"${typed}" in the outside link`, async () => JSON.stringify(await outer()) === JSON.stringify(expected));
      }
      await editorOf(page).getByText("At x").waitFor();
      await editorOf(page).getByText("x, at dusk").waitFor();
      assert.deepEqual(await words(), ["the old a ", "b ", "c gate"], "nothing typed at the link's two ends joined it");
      await saved(page);
      // From right beside the name, Remove link takes the whole link.
      await cursor(0, 15);
      await row.click();
      await waitFor("the page link's words to be plain text", async () => (await words()).length === 0);
      await saved(page);
      assert.doesNotMatch(await storedBody(notes.id), /"type":"pageLink"/);
    } finally {
      await done(context);
    }
  });

  test("a page link over a name and a line break is one link: its Status mark stands once, a paste of its copy is one more, and Edit and Remove link from its first words take all of it, as an outside link's do", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    await setProps(dm, campaign.id, mira.id, { fields: { status: "dead" } });
    const port = await newPage(dm, campaign.id, "place", "Port Ash");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const [over, inside] = ["0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", "a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d"];
    const linked = (text: string) => ({ type: "text", text, marks: [{ type: "pageLink", attrs: { link: over } }] });
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "At " }, linked("the old "), { type: "pageMention", attrs: { link: inside, text: "Port Ash" } }, linked(" gate"), { type: "hardBreak" }, linked("by the sea"), { type: "text", text: ", at dusk" }] }] };
    const stored = await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${notes.id}/body`, { baseRev: 0, saveId: "e0e0e0e0-0000-4000-8000-000000000002", doc, newLinks: { [over]: mira.id, [inside]: port.id } });
    assert.equal(stored.status, 200);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    const texts = (id: string) => editorOf(page).locator(`a.hoard-page-link[data-hoard-page="${id}"]`);
    const marks = editorOf(page).locator(".hoard-link-mark");
    const bar = page.getByRole("toolbar", { name: "Formatting" });
    /** The handles of the page links the stored body holds, each once, in order. */
    const handles = async () => [...new Set([...(await storedBody(notes.id)).matchAll(/"type":"pageLink","attrs":\{"link":"([^"]+)"|"attrs":\{"link":"([^"]+)"\},"type":"pageLink"/g)].map((m) => m[1] ?? m[2]))];
    try {
      await editorReady(page);
      assert.deepEqual(await texts(mira.id).allTextContents(), ["the old ", " gate", "by the sea"]);
      assert.equal(await marks.count(), 1, "one Status mark");
      assert.equal(await marks.evaluate((el) => (el as unknown as { previousElementSibling: { textContent: string } }).previousElementSibling.textContent), "by the sea", "after its last words");
      assert.equal(await marks.getByRole("img", { name: ", dead", exact: true }).count(), 1, "said in the same place");
      // A copy of the line, pasted after it, is one more link with a mark of its own.
      await editorOf(page).focus();
      await page.keyboard.press("ControlOrMeta+a");
      let html = "";
      await waitFor("the line's copy", async () => (html = await copy(page)).includes("at dusk"));
      await page.keyboard.press("ArrowRight");
      // The editor hears of a moved cursor after the key, and a paste before then replaces the line.
      await waitFor("the cursor after the line", async () => (await copy(page)) === "");
      await paste(page, html);
      await waitFor("the pasted link", async () => (await texts(mira.id).count()) === 6);
      assert.equal(await marks.count(), 2, "one Status mark for each link");
      await saved(page);
      assert.equal((await handles()).length, 2, "the paste made one link");
      // Another page for the first link, from its first words.
      await texts(mira.id).first().click();
      await bar.getByText("Mira Vell, dead").waitFor();
      await layoutOk(page, LAPTOP, "link-over-a-name");
      await bar.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByRole("combobox", { name: "Address or page" }).fill("Port Ash");
      await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: "Port Ash" }).waitFor();
      await page.getByRole("button", { name: "Save link" }).click();
      await waitFor("every word of the link to lead to its new page", async () => (await texts(port.id).count()) === 3);
      assert.deepEqual(await texts(port.id).allTextContents(), ["the old ", " gate", "by the sea"]);
      assert.equal(await texts(mira.id).count(), 3, "the pasted link stays");
      await texts(port.id).first().click();
      await bar.getByRole("button", { name: "Remove link", exact: true }).click();
      await waitFor("every word of the link to be plain text", async () => (await texts(port.id).count()) === 0);
      assert.equal(await editorOf(page).locator("a.hoard-mention-link", { hasText: "Port Ash" }).count(), 2, "the names stay");
      // An outside link over a name and a line break.
      await texts(mira.id).first().click();
      await bar.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByRole("combobox", { name: "Address or page" }).fill("https://example.com/gate");
      await page.getByRole("button", { name: "Save link" }).click();
      const outside = editorOf(page).locator('a[href="https://example.com/gate"]');
      await waitFor("every word of the link to lead to the address", async () => (await outside.count()) === 3);
      assert.equal(await texts(mira.id).count(), 0);
      await outside.first().click();
      await bar.getByRole("button", { name: "Remove link", exact: true }).click();
      await waitFor("every word of the outside link to be plain text", async () => (await outside.count()) === 0);
      await saved(page);
      assert.doesNotMatch(await storedBody(notes.id), /"type":"(?:pageLink|link)"/);
    } finally {
      await done(context);
    }
  });

  test("Linked from lists each readable page that links here with its sentence, and a pages field picks its page from the menu limited to its types", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const salt = await newPage(dm, campaign.id, "place", "Saltmere");
    await newPage(dm, campaign.id, "person", "Saltmere Sam");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const first = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      await typeAtEnd(first.page, "We met @Mira");
      await menu(first.page).getByRole("option", { name: /Mira Vell/ }).waitFor();
      await first.page.keyboard.press("Enter");
      await first.page.keyboard.type("at the docks. She paid us well.");
      await saved(first.page);
    } finally {
      await done(first.context);
    }
    for (const size of [PHONE, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${mira.id}`, dm);
      try {
        await editorReady(page);
        const linked = linkedFrom(page, size);
        await linked.getByText("Linked from 1 page").waitFor();
        await linked.getByRole("link", { name: "Session notes" }).waitFor();
        assert.equal(await linked.locator("strong", { hasText: "Mira Vell" }).count(), 1, "the link's words in bold");
        await linked.getByText(/We met/).waitFor();
        const panel = await detailsOf(page);
        // Location takes a Place, so the menu lists Saltmere and not Saltmere Sam.
        await panel.getByRole("button", { name: "Add Location", exact: true }).click();
        await page.keyboard.type("Salt");
        const field = panel.getByRole("listbox", { name: "Location" });
        await field.getByRole("option", { name: /Saltmere/ }).first().waitFor();
        assert.equal(await field.getByRole("option", { name: /Saltmere Sam/ }).count(), 0, "a pages field lists only its types");
        await layoutOk(page, size, "pages-field");
        if (size === LAPTOP) {
          await field.getByRole("option", { name: /^Saltmere/ }).first().click();
          await panel.getByRole("link", { name: "Saltmere" }).waitFor();
          const rows = await linkRows(mira.id);
          assert.deepEqual(rows.map((r) => [r.part, r.target, r.sentence]), [["location", salt.id, "Location: Saltmere"]]);
        } else {
          await page.keyboard.press("Escape");
        }
      } finally {
        await done(context);
      }
    }
    // Saltmere's Linked from names the field's link with its sentence.
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${salt.id}`, dm);
    try {
      await editorReady(page);
      const panel = linkedFrom(page, PHONE);
      await panel.getByRole("link", { name: "Mira Vell" }).waitFor();
      await panel.getByText("Location: Saltmere").waitFor();
      await layoutOk(page, PHONE, "linked-from");
      // A link with an empty sentence lists its page alone: the name level with the picture beside it, and nothing
      // said to describe it.
      await db.query("update page_links set sentence = '', sentence_at = 0, sentence_len = 0 where source_page_id = $1", [mira.id]);
      await page.reload();
      const entry = panel.getByRole("link", { name: "Mira Vell" });
      await entry.waitFor();
      assert.equal(await panel.getByText("Location: Saltmere").count(), 0);
      assert.equal(await entry.getAttribute("aria-describedby"), null);
      const [picture, name] = await Promise.all([entry.locator(":scope > span").first().boundingBox(), entry.locator('[id$="-name"]').boundingBox()]);
      assert.ok(picture && name);
      assert.ok(Math.abs(picture.y + picture.height / 2 - (name.y + name.height / 2)) <= 1, `the name is level with its picture (${picture.y}+${picture.height}, ${name.y}+${name.height})`);
    } finally {
      await done(context);
    }
    // A page nothing links says how to link it.
    const lone = await newPage(dm, campaign.id, "item", "Lantern");
    const empty = await open(NARROW, `/c/${campaign.id}/pages/${lone.id}`, dm);
    try {
      await editorReady(empty.page);
      await empty.page.getByText("No page links here yet. Type @ on another page to link this one.").waitFor();
      await layoutOk(empty.page, NARROW, "linked-from-empty");
    } finally {
      await done(empty.context);
    }
  });

  test("a Player's menu names only their own pages, and its create row makes an only-me page", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    await newPage(dm, campaign.id, "person", "Mira Vell");
    await newPage(player, campaign.id, "person", "Mirabel");
    const notes = await newPage(player, campaign.id, "character", "Corin's notes");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${notes.id}`, player);
    try {
      await typeAtEnd(page, "@Mira");
      await menu(page).getByRole("option", { name: /Mirabel/ }).waitFor();
      assert.equal(await menu(page).getByRole("option", { name: /Mira Vell/ }).count(), 0, "the DM's page never matches");
      const create = menu(page).getByRole("option", { name: /Create Person "Mira"/ });
      await create.getByText("Only me").waitFor();
      await create.click();
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Mira" }).waitFor();
      await saved(page);
      const { rows } = await db.query<{ audience: string; owner: boolean }>("select audience, owner_id = (select id from users where email = $2) as owner from pages where campaign_id = $1 and title = 'Mira'", [campaign.id, player.email]);
      assert.deepEqual(rows, [{ audience: "author", owner: true }]);
    } finally {
      await done(context);
    }
  });

  test("a mention the server refuses holds the save until Remove link, a page link it refuses turns into plain text with a line, a link to a page in the trash reads as its text, and a copied mention pastes as a new handle", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const gone = await newPage(dm, campaign.id, "place", "Saltmere");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const other = await newPage(dm, campaign.id, "lore", "Other notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    try {
      await typeAtEnd(page, "See @Salt");
      await menu(page).getByRole("option", { name: /Saltmere/ }).waitFor();
      await page.keyboard.press("Enter");
      // The target goes for good before the save names it, so the save answers link_refused. A mention's words are the
      // server's, so it holds the save until it is removed (docs/design/m4-audiences.md, section 5.11).
      await db.query("delete from pages where id = $1", [gone.id]);
      await page.getByText("A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them.").waitFor();
      const removeLink = page.getByRole("button", { name: "Remove link", exact: true });
      assert.equal(await removeLink.locator("svg").count(), 0, "a bin would say that the page itself goes");
      await removeLink.click();
      await saved(page);
      const body = await storedBody(notes.id);
      assert.ok(body.includes("See") && !body.includes("pageMention") && !body.includes("Saltmere"), "the mention went");
      assert.deepEqual(await linkRows(notes.id), []);
      // A page link's words were typed, so a refused one becomes its text, with a line.
      const port = await newPage(dm, campaign.id, "place", "Port Ash");
      await typeAtEnd(page, " by the port");
      for (let i = 0; i < "port".length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      await page.getByRole("combobox", { name: "Address or page" }).fill("Port");
      await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /Port Ash/ }).waitFor();
      await db.query("delete from pages where id = $1", [port.id]);
      await page.getByRole("button", { name: "Save link" }).click();
      // The line names the link's own words, as typed.
      await page.getByText("port isn't available, so its link became plain text.").waitFor();
      await saved(page);
      const typed = await storedBody(notes.id);
      assert.ok(typed.includes("by the port") && !typed.includes('"type":"pageLink"'), "the link went as its text");
      assert.deepEqual(await linkRows(notes.id), []);
      // A mention, copied and pasted on another page, names its page in the clipboard and gets a new handle there.
      await typeAtEnd(page, " and @Mira");
      await menu(page).getByRole("option", { name: /Mira Vell/ }).waitFor();
      await page.keyboard.press("Enter");
      await saved(page);
      await page.keyboard.press("ControlOrMeta+a");
      const html = await copy(page);
      assert.ok(html.includes(`data-hoard-page="${mira.id}"`), "the copy names its page");
    } finally {
      await done(context);
    }
    const second = await open(LAPTOP, `/c/${campaign.id}/pages/${other.id}`, dm);
    try {
      // The editor takes no paste while it shows the page read only.
      await editorReady(second.page);
      await editorOf(second.page).click();
      const page = second.page;
      const html = `<p>Ask <span data-type="pageMention" data-hoard-page="${mira.id}">Mira Vell</span> now</p>`;
      await paste(page, html);
      await saved(page);
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Mira Vell" }).waitFor();
      const [mine] = await linkRows(other.id);
      const [theirs] = (await linkRows(notes.id)).filter((r) => r.target === mira.id);
      assert.ok(mine && theirs && mine.target === mira.id && mine.id !== theirs.id, "a new handle with the same target");
      // A page link through the link field: select a word, Link, a page's name, then the page.
      await editorOf(page).focus();
      await page.keyboard.press("ControlOrMeta+End");
      for (let i = 0; i < "now".length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      await page.getByRole("combobox", { name: "Address or page" }).fill("Mira");
      await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /Mira Vell/ }).waitFor();
      await page.getByRole("button", { name: "Save link" }).click();
      await editorOf(page).locator("a.hoard-page-link", { hasText: "now" }).waitFor();
      await saved(page);
      assert.ok((await storedBody(other.id)).includes('"type":"pageLink"'));
      await editorOf(page).locator("a.hoard-page-link").click();
      await page.getByRole("toolbar", { name: "Formatting" }).getByText("Mira Vell").waitFor();
      await layoutOk(page, LAPTOP, "page-link-row");
      // An address in place of the page: the page link goes first, since it excludes an outside link (B5-OPUS-04).
      await page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByRole("combobox", { name: "Address or page" }).fill("https://example.com/docks");
      await page.getByRole("button", { name: "Save link" }).click();
      await editorOf(page).locator('a[href="https://example.com/docks"]', { hasText: "now" }).waitFor();
      assert.equal(await editorOf(page).locator("a.hoard-page-link").count(), 0);
      await saved(page);
      const linked = await storedBody(other.id);
      assert.ok(linked.includes('"href":"https://example.com/docks"') && !linked.includes('"type":"pageLink"'));
      // Text like a host is an address, which needs its scheme, and never offers to make a page (D-261202-39).
      await editorOf(page).focus();
      await page.keyboard.press("ControlOrMeta+Home");
      for (let i = 0; i < "Ask".length; i++) await page.keyboard.press("Shift+ArrowRight");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      await page.getByRole("combobox", { name: "Address or page" }).fill("example.com");
      await page.getByRole("button", { name: "Save link" }).click();
      await page.getByText("Use an address that starts with https:// or mailto:.").waitFor();
      assert.equal(await page.getByRole("listbox", { name: "Pages" }).count(), 0, "no page menu for an address");
      await page.getByRole("combobox", { name: "Address or page" }).press("Escape");
      // A pasted copy naming a page this writer cannot read, or no page at all, never becomes a link (B5-OPUS-12). The
      // mention of a page they cannot read holds the save until Remove link, as any refused mention does, and the rest
      // paste as their text (docs/design/m4-audiences.md, section 5.11).
      const player = await signedUpAccount(server, { displayName: "Corin" });
      await addMember(campaign.id, player.email, "player");
      const hidden = await newPage(player, campaign.id, "person", "Hidden Heron");
      await typeAtEnd(page, " ");
      await paste(page, `<p><span data-type="pageMention" data-hoard-page="${hidden.id}">Hidden Heron</span> and <span data-type="pageMention" data-hoard-page="not-a-page">Odd Otter</span> and <span data-type="pageLink" data-hoard-page="${hidden.id.toUpperCase()}x">Wry Wren</span></p>`);
      await page.getByText("A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them.").waitFor();
      await page.getByRole("button", { name: "Remove link", exact: true }).click();
      await saved(page);
      const pasted = await storedBody(other.id);
      assert.ok(!pasted.includes("Hidden Heron") && pasted.includes("Odd Otter") && pasted.includes("Wry Wren"), "the mention went, the rest pasted as their text");
      assert.equal(pasted.includes(hidden.id), false);
      assert.equal((await linkRows(other.id)).some((r) => r.target === hidden.id), false, "no row names the hidden page");
    } finally {
      await done(second.context);
    }
    // In the trash, a page's links read as their text, with nothing to click.
    await db.query("update pages set trashed_at = now() where id = $1", [mira.id]);
    const third = await open(PHONE, `/c/${campaign.id}/pages/${other.id}`, dm);
    try {
      await editorOf(third.page).getByText("Mira Vell").waitFor();
      assert.equal(await editorOf(third.page).locator("a.hoard-mention-link, a.hoard-page-link").count(), 0);
    } finally {
      await done(third.context);
    }
  });

  test("words linked again lead to the page picked last, after a reload too, and Linked from of the first page no longer lists them, while words stored with two links open and save", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const port = await newPage(dm, campaign.id, "place", "Port Ash");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    const docks = editorOf(page).locator("a.hoard-page-link", { hasText: "docks" });
    const leadsTo = async (id: string) => waitFor("the words lead to the page", async () => (await docks.count()) === 1 && (await docks.getAttribute("data-hoard-page")) === id);
    const pick = async (name: string) => {
      await page.getByRole("combobox", { name: "Address or page" }).fill(name);
      await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name }).waitFor();
      await page.getByRole("button", { name: "Save link" }).click();
    };
    try {
      await typeAtEnd(page, "We met at the docks");
      for (let i = 0; i < "docks".length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      await pick("Mira Vell");
      await leadsTo(mira.id);
      await saved(page);
      await docks.click();
      await page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name: "Edit", exact: true }).click();
      await pick("Port Ash");
      await leadsTo(port.id);
      await saved(page);
      assert.deepEqual((await linkRows(notes.id)).filter((r) => !r.detached).map((r) => r.target), [port.id]);
      await page.reload();
      await leadsTo(port.id);
      for (const [target, count] of [[port, 1], [mira, 0]] as const) {
        await page.goto(`${server.origin}/c/${campaign.id}/pages/${target.id}`);
        await editorReady(page);
        await linkedFrom(page, LAPTOP).getByText(count === 1 ? "Linked from 1 page" : "No page links here yet.").waitFor();
        assert.equal(await linkedFrom(page, LAPTOP).getByRole("link", { name: "Session notes" }).count(), count, target.title);
      }
      // Two links on the same words, as an editor stored them before one took the other's place.
      const [row] = (await linkRows(notes.id)).filter((r) => r.target === port.id);
      const stored = JSON.parse(await storedBody(notes.id)) as { content: Array<{ content: Array<{ marks?: unknown[] }> }> };
      stored.content[0]!.content[1]!.marks!.push({ type: "pageLink", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" } });
      await db.query("update pages set body = $2 where id = $1", [notes.id, JSON.stringify(stored)]);
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${notes.id}`);
      await typeAtEnd(page, " again");
      await saved(page);
      await leadsTo(port.id);
      const body = await storedBody(notes.id);
      assert.ok(body.includes("again") && body.includes(row!.id) && !body.includes("5b0f7e2c"), "the first link stays, whose page the save knew");
    } finally {
      await done(context);
    }
  });

  test("a pages field keeps an entry its writer cannot open when another goes in, and Remove takes any entry, a dead one too (D-261202-38)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const [tide, bells, lamps] = [await newPage(dm, campaign.id, "faction", "Tide Wardens"), await newPage(dm, campaign.id, "faction", "Drowned Bells"), await newPage(dm, campaign.id, "faction", "Lamplighters")];
    await setProps(dm, campaign.id, mira.id, { fields: { factions: [{ pageId: tide.id }, { pageId: bells.id }] } });
    await db.query("update pages set trashed_at = now() where id = $1", [tide.id]);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${mira.id}`, dm);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      // The page in the trash shows by its stored title, with nothing to open, and can still be removed.
      await panel.getByText("Tide Wardens", { exact: true }).waitFor();
      assert.equal(await panel.getByRole("link", { name: "Tide Wardens" }).count(), 0);
      await panel.getByRole("button", { name: "Remove Tide Wardens from Factions", exact: true }).waitFor();
      assert.equal(await panel.getByRole("button", { name: "Remove Tide Wardens from Factions", exact: true }).locator('path[d="M3 6h18"]').count(), 0, "a cross, since a bin would say that the page itself goes");
      await panel.getByRole("button", { name: "Add Factions", exact: true }).click();
      await page.keyboard.type("Lamp");
      await panel.getByRole("listbox", { name: "Factions" }).getByRole("option", { name: /Lamplighters/ }).click();
      await panel.getByRole("link", { name: "Lamplighters" }).waitFor();
      const kept = (await linkRows(mira.id)).filter((r) => r.part === "factions");
      assert.deepEqual(kept.map((r) => r.target).sort(), [tide.id, bells.id, lamps.id].sort(), "the trashed page's link stays");
      // Back from the trash, it is a link again.
      await db.query("update pages set trashed_at = null where id = $1", [tide.id]);
      // A page gone for good leaves a dead entry, which Remove takes.
      await db.query("delete from pages where id = $1", [bells.id]);
      await page.reload();
      await editorReady(page);
      await panel.getByRole("link", { name: "Tide Wardens" }).waitFor();
      await tapTwice(panel.getByRole("button", { name: "Remove Drowned Bells from Factions", exact: true }));
      await waitFor("the dead entry went", async () => (await panel.getByText("Drowned Bells", { exact: true }).count()) === 0);
      const left = (await linkRows(mira.id)).filter((r) => r.part === "factions");
      assert.deepEqual(left.map((r) => r.target).sort(), [tide.id, lamps.id].sort());
    } finally {
      await done(context);
    }
  });

  for (const size of [NARROW, PHONE, LAPTOP]) {
    test(`a field that holds one page is a link with its own Change, whose list shuts without a pick and ends in None, and nothing under it moves, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const corin = await newPage(dm, campaign.id, "person", "Corin");
      const salt = await newPage(dm, campaign.id, "place", "Saltmere");
      await newPage(dm, campaign.id, "place", "Tidewater");
      const tide = await newPage(dm, campaign.id, "faction", "Tide Wardens");
      await setProps(dm, campaign.id, corin.id, { fields: { location: [{ pageId: salt.id }], factions: [{ pageId: tide.id }] } });
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${corin.id}`, dm);
      const boxOf = async (at: Locator) => {
        const box = await at.boundingBox();
        assert.ok(box !== null);
        return box;
      };
      try {
        await editorReady(page);
        const panel = await detailsOf(page);
        const link = panel.getByRole("link", { name: "Saltmere", exact: true });
        const change = panel.getByRole("button", { name: "Change Location", exact: true });
        assert.equal((await change.innerText()).trim(), "Change…");
        assert.equal(await change.locator("[data-arrow]").count(), 0, "it asks for a page first, so it has dots and no arrow");
        const label = panel.getByText("Location", { exact: true });
        const below = panel.getByText("Factions", { exact: true });
        await change.scrollIntoViewIfNeeded();
        const [name, opens] = await Promise.all([boxOf(link), boxOf(change)]);
        assert.ok(name.height >= 44, "the link is as tall as a finger needs");
        assert.ok(opens.x - (name.x + name.width) >= 8, "Change stands apart from the name");
        assert.equal(await panel.getByRole("button", { name: /^Remove Saltmere/ }).count(), 0, "no cross");

        await change.click();
        const list = panel.getByRole("listbox", { name: "Location" });
        await list.getByRole("option", { name: /Saltmere/ }).waitFor();
        const marked = list.getByRole("option", { name: /in this field now/ });
        assert.equal(await marked.count(), 1);
        assert.match((await marked.textContent())!, /Saltmere/, "the page it holds, which another row's highlight says nothing of");
        // The type stands at the end of its row, before the place of the check, which every row keeps.
        await list.getByRole("option", { name: /Tidewater/ }).waitFor();
        const types = await list.getByRole("option").getByText("Place", { exact: true }).evaluateAll((all) => all.map((el) => Math.round((el as unknown as { getBoundingClientRect(): { right: number } }).getBoundingClientRect().right)));
        assert.ok(types.length >= 2 && new Set(types).size === 1, `one column of types: ${types}`);
        await layoutOk(page, size, "one-page-list");
        const cross = await boxOf(panel.getByRole("button", { name: "Remove Tide Wardens from Factions", exact: true }));
        assert.ok(cross.x + cross.width <= size.width, `the cross's target ends in the window, at ${cross.x + cross.width} px`);
        // Nor does a tap beside it, which would move the page under the finger.
        await panel.getByRole("heading").first().click();
        assert.equal(await list.count(), 1);
        await panel.getByRole("button", { name: "Close the list for Location", exact: true }).click();
        await list.waitFor({ state: "detached" });
        await link.waitFor();
        assert.equal(await focusedName(page), "Change Location");
        const linked = async () => (await linkRows(corin.id)).map((row) => row.target).sort();
        assert.deepEqual(await linked(), [salt.id, tide.id].sort(), "shutting it changed nothing");

        // None empties it. Its label and an Add hold the place, so no later field comes up under the finger.
        const apart = async () => (await boxOf(below)).y - (await boxOf(label)).y;
        const before = await apart();
        await change.click();
        await panel.getByRole("button", { name: "None, which empties Location", exact: true }).click();
        const add = panel.getByRole("button", { name: "Add Location", exact: true });
        await add.waitFor();
        assert.equal(await focusedName(page), "Add Location");
        assert.deepEqual(await linked(), [tide.id]);
        assert.ok(Math.abs((await apart()) - before) <= 1, "nothing under it moved");
        await layoutOk(page, size, "one-page-emptied");

        // Opened again, an empty field is one line: its own Add, named, and the one only a DM sees beside or under it.
        await page.reload();
        await editorReady(page);
        await detailsOf(page);
        assert.equal((await add.textContent())?.trim(), "Location");
        const own = panel.getByRole("button", { name: "Add Location only you see", exact: true });
        assert.equal((await own.textContent())?.trim(), "Only you see");
        const [first, second] = await Promise.all([boxOf(add), boxOf(own)]);
        assert.ok(second.x >= first.x + first.width + 4 || second.y >= first.y + first.height + 4, "the two never touch");
        assert.equal(await label.count(), 1, "no label over an empty field");
        await layoutOk(page, size, "one-page-empty");
      } finally {
        await done(context);
      }
    });
  }

  test("a page made from a create row lands on its trigger though the writer typed on, and a slow page from the link field is made once (M3E-ASTRA-04, M3E-ASTRA-05)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    // Each new page waits until the test lets it go.
    let creates = 0;
    let release = () => {};
    let gate = Promise.resolve();
    const hold = () => (gate = new Promise<void>((resolve) => (release = resolve)));
    await page.route(
      (url) => url.pathname === `/api/campaigns/${campaign.id}/pages`,
      async (route) => {
        if (route.request().method() === "POST") {
          creates++;
          await gate;
        }
        await route.continue();
      },
    );
    try {
      await editorReady(page);
      hold();
      await typeAtEnd(page, "Ask @Corin");
      await menu(page).getByRole("option", { name: /Create Person "Corin"/ }).waitFor();
      await page.keyboard.press("Enter");
      await waitFor("the page is asked for", async () => creates === 1);
      await page.keyboard.type(" by the docks");
      release();
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Corin" }).waitFor();
      await saved(page);
      const body = await storedBody(notes.id);
      assert.ok(body.includes('"text":"Corin"') && body.includes("by the docks") && !body.includes("@Corin"), "the mention went over @Corin, and the words typed since stay");
      // The link field: one page however often its submit is pressed while the page is made.
      hold();
      await typeAtEnd(page, " Harbor");
      for (let i = 0; i < "Harbor".length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      const field = page.getByRole("combobox", { name: "Address or page" });
      await field.fill("Harbor Light");
      const row = page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /Create Person "Harbor Light"/ });
      await row.click();
      await waitFor("the page is asked for", async () => creates === 2);
      assert.equal(await page.getByRole("button", { name: "Save link" }).getAttribute("aria-busy"), "true", "Save link waits for the page");
      await field.press("Enter");
      await row.click();
      await sleep(300);
      assert.equal(creates, 2, "one page asked for");
      release();
      await editorOf(page).locator("a.hoard-page-link", { hasText: "Harbor" }).waitFor();
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pages where campaign_id = $1 and title = 'Harbor Light'", [campaign.id]);
      assert.equal(rows[0]?.n, 1);
    } finally {
      release();
      await done(context);
    }
  });

  test("a page made from the link field whose text changes and comes back while it is made is made, and nothing is linked (M3E-SEC-07, M3E-ASTRA-12)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const notes = await newPage(dm, campaign.id, "lore", "Session notes");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${notes.id}`, dm);
    // The new page waits until the test lets it go.
    let creates = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      (url) => url.pathname === `/api/campaigns/${campaign.id}/pages`,
      async (route) => {
        if (route.request().method() === "POST") {
          creates++;
          await gate;
        }
        await route.continue();
      },
    );
    try {
      await editorReady(page);
      await typeAtEnd(page, " Harbor");
      for (let i = 0; i < "Harbor".length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      const field = page.getByRole("combobox", { name: "Address or page" });
      await field.fill("Harbor Light");
      await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /Create Person "Harbor Light"/ }).click();
      await waitFor("the page is asked for", async () => creates === 1);
      // The text changes and comes back before the answer: the same words, but no longer the interaction the page was asked for.
      await field.fill("Harbor Lights");
      await sleep(300);
      await field.fill("Harbor Light");
      await sleep(300);
      release();
      await waitFor("the page, made", async () => (await db.query<{ n: number }>("select count(*)::int as n from pages where campaign_id = $1 and title = 'Harbor Light'", [campaign.id])).rows[0]?.n === 1);
      await sleep(600);
      assert.equal(await editorOf(page).locator("a.hoard-page-link").count(), 0, "no link went in");
      assert.equal(creates, 1);
    } finally {
      release();
      await done(context);
    }
  });

  test("a choice waiting for its answer is dropped once its field closes or stops naming a page, and a click acts only on an answer that still holds its row (M3E-ASTRA-08, M3E-ASTRA-09)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await newPage(dm, campaign.id, "person", "Mira Vell");
    const salt = await newPage(dm, campaign.id, "place", "Saltmere");
    await newPage(dm, campaign.id, "place", "Harbor Light");
    const corin = await newPage(dm, campaign.id, "person", "Corin");
    await setProps(dm, campaign.id, corin.id, { fields: { location: [{ pageId: salt.id }] } });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${corin.id}`, dm);
    // Each match waits while the test holds it, and each properties write is counted.
    let holding = false;
    let release = () => {};
    let gate = Promise.resolve();
    const hold = () => {
      holding = true;
      gate = new Promise<void>((resolve) => (release = resolve));
    };
    let writes = 0;
    await page.route(
      (url) => url.pathname.endsWith("/pages/match") || url.pathname.endsWith("/properties"),
      async (route) => {
        if (route.request().url().endsWith("/properties")) writes++;
        else if (holding) await gate;
        await route.continue();
      },
    );
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      // Escape on a field that names a page, while Enter waits for its answer.
      await panel.getByRole("button", { name: "Change Location", exact: true }).click();
      hold();
      await page.keyboard.type("Harbor");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      assert.equal(await focusedName(page), "Change Location", "the field closed with the focus in it, which goes to what opens it again");
      // The field's menu outlives its closing, so the same text typed again in it must not wake the old Enter.
      await panel.getByRole("button", { name: "Change Location", exact: true }).click();
      await page.keyboard.type("Harbor");
      holding = false;
      release();
      await sleep(600);
      assert.equal(writes, 0, "the field closed, so nothing went");
      assert.deepEqual((await linkRows(corin.id)).map((r) => r.target), [salt.id]);
      await page.keyboard.press("Escape");
      // The link field: a page's name waiting for its answer, then an address in its place.
      await typeAtEnd(page, " Docks");
      for (let i = 0; i < "Docks".length; i++) await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      const field = page.getByRole("combobox", { name: "Address or page" });
      hold();
      await field.fill("Harbor");
      await field.press("Enter");
      await field.fill("https://example.com/docks");
      holding = false;
      release();
      await sleep(600);
      assert.equal(await editorOf(page).locator("a.hoard-page-link").count(), 0, "no page linked");
      await page.getByRole("button", { name: "Save link" }).click();
      await editorOf(page).locator('a[href="https://example.com/docks"]', { hasText: "Docks" }).waitFor();
      // A page whose exact name is typed while its answer waits: no create row, and a click waits for the answer.
      await typeAtEnd(page, " @Mira Vel");
      await menu(page).getByRole("option", { name: /Create Person "Mira Vel"/ }).waitFor();
      hold();
      await page.keyboard.type("l");
      await sleep(300);
      assert.equal(await menu(page).getByRole("option", { name: /Create Person/ }).count(), 0, "no create row until the answer says");
      await menu(page).getByRole("option", { name: /Mira Vell/ }).click();
      holding = false;
      release();
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Mira Vell" }).waitFor();
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pages where campaign_id = $1 and title = 'Mira Vell'", [campaign.id]);
      assert.equal(rows[0]?.n, 1, "no second Mira Vell");
    } finally {
      release();
      await done(context);
    }
  });

  test("a pages field's interaction acts once: a page made for a field closed and opened again meanwhile is not added, and a second Enter during a slow match sends nothing more (M3E-SEC-06, M3E-ASTRA-11)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const salt = await newPage(dm, campaign.id, "place", "Saltmere");
    const harbor = await newPage(dm, campaign.id, "place", "Harbor Light");
    const corin = await newPage(dm, campaign.id, "person", "Corin");
    await setProps(dm, campaign.id, corin.id, { fields: { location: [{ pageId: salt.id }] } });
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${corin.id}`, dm);
    // A page made and each match wait while the test holds them, and each properties write is counted.
    let holding = false;
    let release = () => {};
    let gate = Promise.resolve();
    const hold = () => {
      holding = true;
      gate = new Promise<void>((resolve) => (release = resolve));
    };
    let writes = 0;
    await page.route(
      (url) => url.pathname.endsWith("/pages/match") || url.pathname.endsWith("/properties") || url.pathname.endsWith(`/campaigns/${campaign.id}/pages`),
      async (route) => {
        if (route.request().url().endsWith("/properties")) writes++;
        else if (holding) await gate;
        await route.continue();
      },
    );
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      // A page made from the create row while the field closes and opens again: it is made, and the field keeps Saltmere.
      await panel.getByRole("button", { name: "Change Location", exact: true }).click();
      await page.keyboard.type("Driftwood");
      await panel.getByRole("option", { name: /Create Place "Driftwood"/ }).waitFor();
      hold();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      await panel.getByRole("button", { name: "Change Location", exact: true }).click();
      holding = false;
      release();
      await waitFor("the page made", async () => (await db.query("select 1 from pages where campaign_id = $1 and title = 'Driftwood'", [campaign.id])).rowCount === 1 || null);
      await sleep(600);
      assert.equal(writes, 0, "the field opened again took nothing from the interaction before");
      assert.deepEqual((await linkRows(corin.id)).map((r) => r.target), [salt.id]);
      // Enter twice while the match waits: one write.
      hold();
      await page.keyboard.type("Harbor");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      holding = false;
      release();
      await waitFor("the change stored", async () => (await linkRows(corin.id)).some((r) => r.target === harbor.id) || null);
      await sleep(600);
      assert.equal(writes, 1, "one write for one interaction");
      // The link field, with nothing selected: Enter twice while the match waits writes the page's title once.
      await typeAtEnd(page, " Ask at ");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      const field = page.getByRole("combobox", { name: "Address or page" });
      hold();
      await field.fill("Harbor");
      await field.press("Enter");
      await field.press("Enter");
      holding = false;
      release();
      await editorOf(page).locator("a.hoard-page-link", { hasText: "Harbor Light" }).waitFor();
      await sleep(600);
      assert.equal(await editorOf(page).locator("a.hoard-page-link").count(), 1, "one page linked");
    } finally {
      release();
      await done(context);
    }
  });

  test("a pages field change held on the device outlives a slow answer, a closed tab and the next opening, and the sender sends one too (B5-OPUS-16)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const [tide, bells, lamps, reeds] = [
      await newPage(dm, campaign.id, "faction", "Tide Wardens"),
      await newPage(dm, campaign.id, "faction", "Drowned Bells"),
      await newPage(dm, campaign.id, "faction", "Lamplighters"),
      await newPage(dm, campaign.id, "faction", "Reed Runners"),
    ];
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const corin = await newPage(dm, campaign.id, "person", "Corin");
    await setProps(dm, campaign.id, mira.id, { fields: { factions: [{ pageId: tide.id }, { pageId: bells.id }, { pageId: lamps.id }] } });
    await setProps(dm, campaign.id, corin.id, { fields: { factions: [{ pageId: tide.id }, { pageId: reeds.id }] } });
    const factions = async (pageId: string) => (await linkRows(pageId)).filter((r) => r.part === "factions").map((r) => r.target).sort();
    // How many entries the copy of `pageId` on this device holds for its Factions, or null for none.
    const copied = (page: Page, pageId: string) =>
      page.evaluate((id) => {
        const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
        const key = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").find((k) => k.startsWith("hoard.draft.") && k.endsWith(`.${id}`));
        const record = key === undefined ? null : (JSON.parse(storage.getItem(key) ?? "null") as { edits?: { props?: { fields?: { factions?: unknown[] } } } } | null);
        return record?.edits?.props?.fields?.factions?.length ?? null;
      }, pageId);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${mira.id}`, dm);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      // An answer slower than the copy's 300 ms: the copy holds the change meanwhile, and the editor goes on.
      let slow = true;
      await page.route(
        (url) => url.pathname.endsWith(`/pages/${mira.id}/properties`),
        async (route) => {
          if (slow) await sleep(1_500);
          await route.continue();
        },
      );
      await tapTwice(panel.getByRole("button", { name: "Remove Drowned Bells from Factions", exact: true }));
      await waitFor("the copy holds the change", async () => (await copied(page, mira.id)) === 2 || null);
      await sleep(400);
      assert.equal(await page.getByText("Editing moved to another tab.").count(), 0, "the editor goes on");
      assert.equal(await editorOf(page).getAttribute("contenteditable"), "true");
      await waitFor("the change stored", async () => (await factions(mira.id)).length === 2 || null);
      await waitFor("the copy let it go", async () => (await copied(page, mira.id)) === null || null);
      slow = false;
      // Offline, the change waits in the copy, which outlives the tab, and the next opening sends it.
      await context.setOffline(true);
      await tapTwice(panel.getByRole("button", { name: "Remove Lamplighters from Factions", exact: true }));
      await waitFor("the copy holds the change", async () => (await copied(page, mira.id)) === 1 || null);
      await page.close();
      assert.deepEqual(await factions(mira.id), [tide.id, lamps.id].sort(), "nothing sent offline");
      await context.setOffline(false);
      const again = await context.newPage();
      watched.push(again);
      const againWatch = new ConsoleWatch();
      againWatch.attach(again);
      consoles.push(againWatch);
      await again.goto(`${server.origin}/c/${campaign.id}/pages/${mira.id}`);
      await waitFor("the next opening sent it", async () => (await factions(mira.id)).length === 1 || null);
      assert.deepEqual(await factions(mira.id), [tide.id]);
      // Another page's change held offline goes from the sender when the app starts again on another screen.
      await again.goto(`${server.origin}/c/${campaign.id}/pages/${corin.id}`);
      await editorReady(again);
      await context.setOffline(true);
      await tapTwice((await detailsOf(again)).getByRole("button", { name: "Remove Reed Runners from Factions", exact: true }));
      await waitFor("the copy holds the change", async () => (await copied(again, corin.id)) === 1 || null);
      await again.close();
      await context.setOffline(false);
      const home = await context.newPage();
      watched.push(home);
      const homeWatch = new ConsoleWatch();
      homeWatch.attach(home);
      consoles.push(homeWatch);
      await home.goto(`${server.origin}/c/${campaign.id}`);
      await waitFor("the sender sent it", async () => (await factions(corin.id)).length === 1 || null);
      assert.deepEqual(await factions(corin.id), [tide.id]);
    } finally {
      await done(context);
    }
  });

  test("a body replaced while a pages field's change waits keeps the change's titles, through a reload and a type change that drops the field (M3E-ASTRA-10)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await newPage(dm, campaign.id, "faction", "Drowned Bells");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    // The copy of Mira Vell on this device: the titles it keeps for its Factions, and its values kept apart.
    const copy = (page: Page) =>
      page.evaluate((id) => {
        const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
        const key = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").find((k) => k.startsWith("hoard.draft.") && k.endsWith(`.${id}`));
        const record = key === undefined ? null : (JSON.parse(storage.getItem(key) ?? "null") as { edits?: { titles?: Record<string, string>; kept?: Array<{ key: string; value: unknown }> } } | null);
        return { titles: record?.edits?.titles?.factions ?? null, kept: (record?.edits?.kept ?? []).map((k) => [k.key, k.value]) };
      }, mira.id);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${mira.id}`, dm);
    // Every properties write meets no answer, so the change waits in the copy.
    const writes = (url: URL) => url.pathname.endsWith(`/pages/${mira.id}/properties`);
    await page.route(writes, (route) => route.abort("failed"));
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      await panel.getByRole("button", { name: "Add Factions", exact: true }).click();
      await page.keyboard.type("Drowned");
      await panel.getByRole("option", { name: /Drowned Bells/ }).waitFor();
      await page.keyboard.press("Enter");
      await waitFor("the copy holds the change with its titles", async () => (await copy(page)).titles === "Drowned Bells" || null);
      // The next opening sends it again, to no answer, so this opening's store never learns the page's title.
      await page.reload();
      await editorReady(page);
      // Another device's body, shown as the tab is shown again, replaces the editor's on the same hold.
      const elsewhere = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "From another device." }] }] };
      await db.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [mira.id, JSON.stringify(elsewhere)]);
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await editorOf(page).getByText("From another device.").waitFor();
      await sleep(700);
      assert.equal((await copy(page)).titles, "Drowned Bells", "the copy made for the new body keeps the titles");
      // Once the page's type has no Factions, the next opening keeps the change apart as its titles.
      await page.unroute(writes);
      await db.query("update pages set type = 'handout' where id = $1", [mira.id]);
      await page.reload();
      await page.getByText("Factions isn't part of a Handout any more", { exact: false }).waitFor();
      await waitFor("kept on the device", async () => (await copy(page)).kept.length > 0 || null);
      assert.deepEqual((await copy(page)).kept, [["factions", "Drowned Bells"]]);
    } finally {
      await done(context);
    }
  });

  test("a page that reads only previews a mention and a page link at once as the keyboard focuses each", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const saltmere = await newPage(dm, campaign.id, "place", "Saltmere");
    const log = await newPage(dm, campaign.id, "lore", "Harbor log");
    const [mention, pageLink] = [crypto.randomUUID(), crypto.randomUUID()];
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Ask " },
            { type: "pageMention", attrs: { link: mention, text: "Mira Vell" } },
            { type: "text", text: " about " },
            { type: "text", marks: [{ type: "pageLink", attrs: { link: pageLink } }], text: "the drowned town" },
            { type: "text", text: "." },
          ],
        },
      ],
    };
    const res = await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${log.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc, newLinks: { [mention]: mira.id, [pageLink]: saltmere.id } });
    assert.equal(res.status, 200, await res.text());
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${log.id}`, dm, { noLocks: true });
    try {
      await page.getByText("This browser can't edit pages.", { exact: false }).waitFor();
      const card = page.getByRole("tooltip");
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Mira Vell" }).focus();
      await card.getByText("Person", { exact: true }).waitFor();
      await editorOf(page).locator("a.hoard-page-link", { hasText: "the drowned town" }).focus();
      await card.getByText("Place", { exact: true }).waitFor();
      assert.equal(await card.getByText("Person", { exact: true }).count(), 0, "one card at a time");
      await editorOf(page).locator("a.hoard-page-link").blur();
      await waitFor("the card closed", async () => (await card.count()) === 0);
    } finally {
      await done(context);
    }
  });
});

describe("the links' protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning", () => {
    assert.ok(watched.length > 5, "the suite watched its pages");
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
