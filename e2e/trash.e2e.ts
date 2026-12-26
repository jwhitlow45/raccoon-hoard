import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, pageHeaders, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * The trash in the browser (docs/design/m3-pages.md, sections 5.9, 5.10
 * and 8, Appendix G, and section 12's Flows end to end and Narrow screens
 * for the trash). A DM deletes a page from its menu, which first sends a
 * title typed just before, undoes it from the list, deletes it again,
 * opens it from the trash read only and restores it, then deletes it for
 * good after its step, and a link to it reads as plain text while it is in
 * the trash and after, and as a link again once restored. The list says the
 * page is moving at once, and in the trash only the row whose request is
 * out reads as busy. A page moved to the trash by another DM while it is
 * written says who moved it and offers **Restore page**, which brings it
 * back and saves the text written since, and its line and the page's own
 * never show together, even for a frame. A Viewer's index has no Trash,
 * and an archived campaign's trash shows without its buttons. Every screen and state is checked at 320,
 * 360, 390 and 768 px with an 80-character title, and every page records
 * each `securitypolicyviolation` and console error, which the last test
 * fails on.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = { width: number; height: number; phone: boolean };
const PHONE = WIDTHS[2];
const TABLET = WIDTHS[3];
const LAPTOP: Size = { width: 1280, height: 800, phone: false };

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];
const watched: Page[] = [];
const seenViolations: string[] = [];

before(async () => {
  // A DM here makes campaigns at each width, past the default 5 a day.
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

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m3f-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** Taps on a phone and clicks elsewhere, as a person would. */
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
    // A request with no body names no content type, as the app's own client sends one.
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

async function trash(account: TestAccount, campaignId: string, pageId: string): Promise<void> {
  const res = await api(account, "DELETE", `/api/campaigns/${campaignId}/pages/${pageId}`);
  if (res.status !== 204) throw new Error(`a delete answered ${res.status}: ${await res.text()}`);
}

/** A body whose one paragraph mentions `target`, saved through the body route, so its link has its row. */
async function mention(account: TestAccount, campaignId: string, source: PageAnswer, target: PageAnswer): Promise<void> {
  const handle = randomUUID();
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "The ferry stops at " }, { type: "pageMention", attrs: { link: handle, text: target.title } }, { type: "text", text: "." }] }] };
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${source.id}/body`, { baseRev: source.bodyRev, saveId: randomUUID(), doc, newLinks: { [handle]: target.id } });
  if (res.status !== 200) throw new Error(`a body save answered ${res.status}: ${await res.text()}`);
}

async function stored(pageId: string): Promise<{ title: string; trashed: boolean; body: string } | undefined> {
  const { rows } = await db.query<{ title: string; trashed: boolean; body: unknown }>("select title, trashed_at is not null as trashed, body from pages where id = $1", [pageId]);
  const row = rows[0];
  return row ? { title: row.title, trashed: row.trashed, body: JSON.stringify(row.body) } : undefined;
}

/** Moves through the index, a tap that makes the shell ask for the campaign again. */
async function tapIndex(page: Page, size: Size, entry: string): Promise<void> {
  if (size.phone) {
    await page.getByRole("button", { name: "Menu" }).tap();
    await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: entry, exact: true }).tap();
  } else {
    await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: entry, exact: true }).click();
  }
}

function editorOf(page: Page): Locator {
  return page.getByRole("textbox", { name: "Page text" });
}

/** Waits for the editor's chunk and the page's lock, as a writer sees the page once it has loaded. */
async function editorReady(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

async function deleteFromMenu(page: Page, size: Size): Promise<void> {
  await press(size, page.getByRole("button", { name: "Page actions" }));
  const remove = page.getByRole("group", { name: "Page actions" }).getByRole("button", { name: "Delete page" });
  assert.match((await remove.getAttribute("data-kind")) ?? "", /^remove/, "red");
  assert.equal(await remove.locator("svg").count(), 1, "with its bin");
  await press(size, remove);
}

/**
 * Marks any moment the page's own trashed line and the editor's line for a
 * page moved there meanwhile are both in the page, however short, so a
 * frame that shows the two together fails the test.
 */
const WATCH_BOTH_LINES = `(() => {
  window.__bothLines = false;
  new MutationObserver(() => {
    const text = document.querySelector("main")?.textContent ?? "";
    if (text.includes("This page is in the trash.") && text.includes("moved this page to the trash while you were writing")) window.__bothLines = true;
  }).observe(document, { childList: true, subtree: true, characterData: true });
})()`;

const TRASHED_PAGE = /^This page is in the trash\. It's deleted for good on [A-Z][a-z]{2} \d{1,2}(, \d{4})?\.$/;
const ROW = /^Deleted [A-Z][a-z]{2} \d{1,2}(, \d{4})? by (Bree|a former member)$/;
const PURGED = /^Gone for good on [A-Z][a-z]{2} \d{1,2}(, \d{4})?$/;

describe("the trash, end to end", () => {
  test("Delete page sends the title typed just before, then Undo, the trash, a trashed page read only, Restore, and Delete now with its step, with a link that follows each", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const saltmere = await newPage(dm, campaign.id, "place", "Saltmere");
    const log = await newPage(dm, campaign.id, "lore", "Harbor log");
    await mention(dm, campaign.id, log, saltmere);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${saltmere.id}`, dm);
    try {
      // A title typed and not yet answered goes before the page moves (D-261202-33): the delete waits for its answer.
      const sent: string[] = [];
      page.on("request", (req) => sent.push(`${req.method()} ${new URL(req.url()).pathname}`));
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/properties", async (route) => {
        await held;
        await route.continue();
      });
      const title = page.getByRole("textbox", { name: "Title" });
      await title.fill("Saltmere Ruins");
      await deleteFromMenu(page, PHONE);
      await page.waitForURL(`${server.origin}/c/${campaign.id}/places`);
      await waitFor("the title's write sent", () => sent.includes(`POST /api/campaigns/${campaign.id}/pages/${saltmere.id}/properties`));
      await sleep(500);
      assert.equal(sent.includes(`DELETE /api/campaigns/${campaign.id}/pages/${saltmere.id}`), false, "the delete waits for the title's answer");
      // The list says so at once, while the title's write and the move still go (Appendix G).
      await page.getByRole("status").filter({ hasText: "Moving Saltmere Ruins to the trash…" }).waitFor();
      await layoutOk(page, PHONE, "list-moving");
      release();
      await page.unrouteAll({ behavior: "wait" });
      const notice = page.getByRole("status").filter({ hasText: "Saltmere Ruins is in the trash." });
      await notice.waitFor();
      assert.deepEqual(await stored(saltmere.id).then((s) => [s?.title, s?.trashed]), ["Saltmere Ruins", true]);
      // The list reads its rows again once the notice shows, so its count is waited for, not read once (M4B-FLAKE-4).
      await waitFor("the list leaving it out", async () => (await page.getByRole("list").getByRole("link", { name: /Saltmere/ }).count()) === 0 || null);
      await layoutOk(page, PHONE, "list-in-trash");

      // Undo brings it back, into the list and the count.
      await notice.getByRole("button", { name: "Undo" }).tap();
      await page.getByRole("status").filter({ hasText: "Saltmere Ruins is back." }).waitFor();
      await page.getByRole("list").getByRole("link", { name: /Saltmere Ruins/ }).waitFor();
      assert.equal((await stored(saltmere.id))?.trashed, false);

      // Deleted again from its page: the link to it reads as its text, and the trash lists it.
      await page.getByRole("list").getByRole("link", { name: /Saltmere Ruins/ }).tap();
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      await deleteFromMenu(page, PHONE);
      await page.getByRole("status").filter({ hasText: "Saltmere Ruins is in the trash." }).waitFor();
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${log.id}`);
      await editorReady(page);
      await editorOf(page).getByText("Saltmere").waitFor();
      assert.equal(await editorOf(page).locator("a.hoard-mention-link").count(), 0, "a link to a trashed page reads as text");

      await tapIndex(page, PHONE, "Trash");
      await page.getByRole("heading", { level: 1, name: "Trash" }).waitFor();
      await page.getByText("Deleted pages stay here for 30 days, then they're deleted for good.").waitFor();
      const row = page.getByRole("listitem").filter({ hasText: "Saltmere Ruins" });
      await row.getByText(/^Gone for good on /).waitFor();
      const when = await row.getByText(/^Deleted /).textContent();
      const purged = await row.getByText(/^Gone for good on /).textContent();
      assert.match(when ?? "", ROW);
      assert.match(purged ?? "", PURGED);
      await layoutOk(page, PHONE, "trash");

      // Opened from the trash, it reads only, with its date and Restore.
      await row.getByRole("link", { name: /Saltmere Ruins/ }).tap();
      const line = page.getByRole("status").filter({ hasText: "This page is in the trash." });
      assert.match(((await line.locator("p").textContent()) ?? "").trim(), TRASHED_PAGE);
      assert.equal(await page.getByRole("textbox", { name: "Title" }).count(), 0, "read only");
      await layoutOk(page, PHONE, "trashed-page");
      await line.getByRole("button", { name: "Restore" }).tap();
      await editorReady(page);
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      assert.equal((await stored(saltmere.id))?.trashed, false);
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${log.id}`);
      await editorReady(page);
      await editorOf(page).locator("a.hoard-mention-link", { hasText: "Saltmere Ruins" }).waitFor();

      // Restore from the trash itself, then Delete now, after its step. Only the row whose request is out reads as
      // busy, another row acts meanwhile, and its answer leaves a third row's step open.
      const pier = await newPage(dm, campaign.id, "place", "Old pier");
      const lamp = await newPage(dm, campaign.id, "place", "Lamp house");
      for (const p of [pier, lamp, saltmere]) await trash(dm, campaign.id, p.id);
      await page.goto(`${server.origin}/c/${campaign.id}/trash`);
      const saltmereRow = page.getByRole("listitem").filter({ hasText: "Saltmere Ruins" });
      const pierRow = page.getByRole("listitem").filter({ hasText: "Old pier" });
      const lampRow = page.getByRole("listitem").filter({ hasText: "Lamp house" });
      let releaseRestore = () => {};
      const restoreHeld = new Promise<void>((resolve) => (releaseRestore = resolve));
      await page.route(`**/pages/${saltmere.id}/restore`, async (route) => {
        await restoreHeld;
        await route.continue();
      });
      await saltmereRow.getByRole("button", { name: "Restore" }).tap();
      await waitFor("Saltmere's Restore busy", async () => (await saltmereRow.getByRole("button", { name: "Restore" }).getAttribute("aria-busy")) === "true");
      assert.equal(await pierRow.getByRole("button", { name: "Restore" }).getAttribute("aria-busy"), null, "only the row whose Restore is out is busy");
      await lampRow.getByRole("button", { name: "Delete now" }).tap();
      await pierRow.getByRole("button", { name: "Restore" }).tap();
      await page.getByText("Old pier is restored.").waitFor();
      assert.equal(await lampRow.getByRole("button", { name: "Delete for good" }).count(), 1, "another row's answer leaves this row's step open");
      releaseRestore();
      await page.unrouteAll({ behavior: "wait" });
      await page.getByText("Saltmere Ruins is restored.").waitFor();
      await lampRow.getByRole("button", { name: "Delete for good" }).tap();
      await page.getByText("Lamp house is deleted for good.").waitFor();
      await page.getByText("The trash is empty.").waitFor();
      await trash(dm, campaign.id, saltmere.id);
      await page.reload();
      const again = page.getByRole("listitem").filter({ hasText: "Saltmere Ruins" });
      await again.getByRole("button", { name: "Delete now" }).tap();
      await again.getByText("Delete Saltmere Ruins for good? Links to it become plain text. This can't be undone.").waitFor();
      await layoutOk(page, PHONE, "trash-delete-step");
      await again.getByRole("button", { name: "Cancel" }).tap();
      assert.equal(await stored(saltmere.id).then((s) => s?.trashed), true, "Cancel deletes nothing");
      await again.getByRole("button", { name: "Delete now" }).tap();
      // Delete for good reads as busy while it is out, and the row's Restore does not.
      let releaseDelete = () => {};
      const deleteHeld = new Promise<void>((resolve) => (releaseDelete = resolve));
      await page.route(`**/trash/${saltmere.id}`, async (route) => {
        await deleteHeld;
        await route.continue();
      });
      await again.getByRole("button", { name: "Delete for good" }).tap();
      await waitFor("Delete for good busy", async () => (await again.getByRole("button", { name: "Delete for good" }).getAttribute("aria-busy")) === "true");
      assert.equal(await again.getByRole("button", { name: "Restore" }).getAttribute("aria-busy"), null, "the row's Restore is not what is out");
      releaseDelete();
      await page.unrouteAll({ behavior: "wait" });
      await page.getByText("Saltmere Ruins is deleted for good.").waitFor();
      await page.getByText("The trash is empty.").waitFor();
      assert.equal(await stored(saltmere.id), undefined);
      await layoutOk(page, PHONE, "trash-empty");

      // The link to it is plain text for good.
      await page.goto(`${server.origin}/c/${campaign.id}/pages/${log.id}`);
      await editorReady(page);
      await editorOf(page).getByText("Saltmere").waitFor();
      assert.equal(await editorOf(page).locator("a.hoard-mention-link").count(), 0);
    } finally {
      await done(context);
    }
  });

  test("Restore and Delete now stand beside the words of a page on a wide window, and on a phone under them, from the words' edge to the row's end", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    for (const title of ["Old pier", "Lamp house"]) await trash(dm, campaign.id, (await newPage(dm, campaign.id, "place", title)).id);
    for (const size of [WIDTHS[0], PHONE, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/trash`, dm);
      try {
        const row = page.getByRole("listitem").filter({ hasText: "Old pier" });
        const box = async (target: Locator) => (await target.boundingBox())!;
        const words = await box(row.getByText("Old pier", { exact: true }));
        const link = await box(row.getByRole("link"));
        const restore = await box(row.getByRole("button", { name: "Restore" }));
        const remove = await box(row.getByRole("button", { name: "Delete now" }));
        const said = JSON.stringify({ words, link, restore, remove });
        assert.equal(Math.round(restore.y), Math.round(remove.y), `on one line at ${size.width} px: ${said}`);
        if (size.phone) {
          assert.ok(restore.y >= link.y + link.height, `under the words at ${size.width} px: ${said}`);
          assert.ok(Math.abs(restore.x - words.x) <= 1, `from the words' edge at ${size.width} px: ${said}`);
          assert.ok(Math.abs(remove.x + remove.width - (link.x + link.width)) <= 1, `to the row's end at ${size.width} px: ${said}`);
        } else {
          assert.ok(restore.x >= link.x + link.width && remove.x > restore.x, `after the words and their arrow at ${size.width} px: ${said}`);
          assert.ok(Math.abs(restore.y + restore.height / 2 - (link.y + link.height / 2)) <= 1, `level with the words at ${size.width} px: ${said}`);
        }
        await layoutOk(page, size, "trash-rows");
      } finally {
        await done(context);
      }
    }
  });

  test("a tap that waits turns a sign, takes no second tap and keeps the focus, a screen reader hears it once, and then how it ended", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const salt = await newPage(dm, campaign.id, "place", "Saltmere");
    await trash(dm, campaign.id, salt.id);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/trash`, dm);
    try {
      const restore = page.getByRole("button", { name: "Restore", exact: true });
      await restore.waitFor();
      let sent = 0;
      let answer = (): void => undefined;
      const asked = new Promise<void>((resolve) => (answer = resolve));
      await context.route("**/restore", async (route) => {
        sent++;
        await asked;
        await route.continue();
      });
      // Every word the hidden line and the page's own line are given, in order, as a screen reader would hear them.
      await page.evaluate(() => {
        type Node = { nodeType: number; parentElement: El | null; textContent: string | null };
        type El = Node & { closest(s: string): El | null };
        const w = globalThis as unknown as { __heard: string[]; document: { body: El }; MutationObserver: new (run: (all: Array<{ target: Node; addedNodes: ArrayLike<Node> }>) => void) => { observe(at: El, what: object): void } };
        w.__heard = [];
        new w.MutationObserver((all) => {
          for (const change of all) {
            const live = (change.target.nodeType === 1 ? (change.target as El) : change.target.parentElement)?.closest("[data-hoard-working], [role=status]");
            if (live && live.textContent && w.__heard.at(-1) !== live.textContent) w.__heard.push(live.textContent);
          }
        }).observe(w.document.body, { subtree: true, childList: true, characterData: true });
      });
      const box = await restore.boundingBox();
      assert.ok(box);
      const wide = box.width;
      await restore.tap();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await page.keyboard.press("Enter");
      await restore.locator("[data-hoard-spinner]").waitFor();
      await waitFor("the word said", async () => (await page.locator("[data-hoard-working]").textContent()) === "Restoring" || null);
      assert.equal(sent, 1, "three taps, one request");
      assert.equal(await restore.evaluate((el) => (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === el), true, "it keeps the focus");
      assert.equal((await restore.boundingBox())?.width, wide, "and its width");
      await layoutOk(page, PHONE, "trash-restoring");
      answer();
      await page.getByText("Saltmere is restored.").waitFor();
      await waitFor("the word gone", async () => (await page.locator("[data-hoard-working]").textContent()) === "" || null);
      assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { __heard: string[] }).__heard), ["Restoring", "Saltmere is restored."]);
    } finally {
      await done(context);
    }
  });

  test("a page another DM moves to the trash while it is written says who moved it, and Restore page brings it back and saves the text written since", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "dm");
    const made = await newPage(bree, campaign.id, "lore", "The drowned bells");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, bree);
    try {
      await page.addInitScript(WATCH_BOTH_LINES);
      await page.evaluate(WATCH_BOTH_LINES);
      await editorReady(page);
      await trash(corin, campaign.id, made.id);
      await editorOf(page).focus();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.type("They ring at low tide.");
      const line = page.getByRole("status").filter({ hasText: "Corin moved this page to the trash while you were writing. Restore it to keep your changes." });
      await line.waitFor();
      // One line says so: the page's own trashed line stays away while the editor's says it.
      assert.equal(await page.getByText("This page is in the trash.", { exact: false }).count(), 0);
      assert.equal(await page.evaluate("window.__bothLines"), false, "the two lines showed together");
      await layoutOk(page, PHONE, "trashed-meanwhile");
      // Opened again, the text kept on this device brings the editor's line back, never beside the page's own for a frame.
      await page.reload();
      await line.waitFor();
      assert.equal(await page.getByText("This page is in the trash.", { exact: false }).count(), 0);
      assert.equal(await page.evaluate("window.__bothLines"), false, "the two lines showed together as the page opened");
      await line.getByRole("button", { name: "Restore page" }).tap();
      await waitFor("the text written since, saved", async () => {
        const now = await stored(made.id);
        return now?.trashed === false && now.body.includes("They ring at low tide.");
      });
      await editorReady(page);
      await waitFor("Saved", async () => ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim().startsWith("Saved"));
    } finally {
      await done(context);
    }
  });

  test("a Viewer's index has no Trash, a Player's trash lists only their own pages, and an archived campaign's trash and trashed page show without their buttons", async () => {
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "viewer");
    const dmPage = await newPage(bree, campaign.id, "place", "Saltmere");
    const own = await newPage(corin, campaign.id, "person", "Corin's contact");
    await trash(bree, campaign.id, dmPage.id);
    await trash(corin, campaign.id, own.id);
    const viewer = await open(TABLET, `/c/${campaign.id}`, dana);
    const player = await open(TABLET, `/c/${campaign.id}/trash`, corin);
    try {
      const index = viewer.page.getByRole("navigation", { name: "Campaign" });
      await index.getByRole("link", { name: "Settings", exact: true }).waitFor();
      assert.equal(await index.getByRole("link", { name: "Trash", exact: true }).count(), 0, "a Viewer's index has no Trash");
      await player.page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: "Trash", exact: true }).waitFor();
      await player.page.getByRole("listitem").filter({ hasText: "Corin's contact" }).waitFor();
      assert.equal(await player.page.getByText("Saltmere").count(), 0, "a Player's trash holds only their own pages");

      const res = await fetch(`${server.origin}/api/campaigns/${campaign.id}/archive`, { method: "POST", headers: await pageHeaders(server, bree), body: "{}" });
      assert.equal(res.status, 200);
      const { context, page } = await open(TABLET, `/c/${campaign.id}/trash`, bree);
      try {
        const row = page.getByRole("listitem").filter({ hasText: "Saltmere" });
        await row.getByText(/^Gone for good on /).waitFor();
        assert.equal(await row.getByRole("button").count(), 0, "no Restore and no Delete now in an archived campaign");
        await row.getByRole("link", { name: /Saltmere/ }).click();
        const line = page.getByRole("status").filter({ hasText: "This page is in the trash." });
        await line.waitFor();
        assert.equal(await line.getByRole("button", { name: "Restore" }).count(), 0);
        await layoutOk(page, TABLET, "trashed-page-archived");
      } finally {
        await done(context);
      }
    } finally {
      await Promise.all([done(viewer.context), done(player.context)]);
    }
  });
});

describe("narrow screens", () => {
  // And at 1,280 px, where the index stands at the side with its Trash row.
  for (const size of [...WIDTHS, LAPTOP]) {
    test(`the list after Delete page, the trash with its step and its outcome, and a trashed page at ${size.width} px, with an 80-character title`, async () => {
      await clearLoopbackLimits();
      const dm = await signedUpAccount(server, { displayName: "Bree Ashgrove of the Long Name Guild Xyz" });
      const campaign = await newCampaign(server, dm, longCampaignName());
      const long = `${"Saltmere of the Drowned Bells ".repeat(3)}`.slice(0, 80).trimEnd();
      const made = await newPage(dm, campaign.id, "place", long);
      const other = await newPage(dm, campaign.id, "person", `${"Mira Vell the Harbormaster ".repeat(4)}`.slice(0, 80).trimEnd());
      await trash(dm, campaign.id, other.id);
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        await press(size, page.getByRole("button", { name: "Page actions" }));
        await page.getByRole("group", { name: "Page actions" }).getByRole("button", { name: "Delete page" }).waitFor();
        await layoutOk(page, size, "page-actions-delete");
        await press(size, page.getByRole("group", { name: "Page actions" }).getByRole("button", { name: "Delete page" }));
        await page.getByRole("status").filter({ hasText: `${long} is in the trash.` }).waitFor();
        await layoutOk(page, size, "list-in-trash-long");

        await tapIndex(page, size, "Trash");
        const row = page.getByRole("listitem").filter({ hasText: long });
        await row.getByRole("button", { name: "Delete now" }).waitFor();
        await layoutOk(page, size, "trash-long");
        await press(size, row.getByRole("button", { name: "Delete now" }));
        await row.getByRole("button", { name: "Delete for good" }).waitFor();
        await layoutOk(page, size, "trash-step-long");
        await press(size, row.getByRole("button", { name: "Restore" }));
        await page.getByText(`${long} is restored.`).waitFor();
        await layoutOk(page, size, "trash-restored-long");

        await page.goto(`${server.origin}/c/${campaign.id}/pages/${other.id}`);
        await page.getByRole("status").filter({ hasText: "This page is in the trash." }).waitFor();
        await layoutOk(page, size, "trashed-page-long");
        await sleep(50);
      } finally {
        await done(context);
      }
    });
  }
});

describe("the trash's protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning, but for the browser's own line for a refused request", () => {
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
