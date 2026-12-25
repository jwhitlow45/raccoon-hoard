import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { renewedHandle } from "../client/editor/sharedHandles.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Secrets in the browser (docs/design/m4-audiences.md, sections 5.7, 5.9
 * and 8, Appendix C, and section 12's Flows end to end, Device copies and
 * Narrow screens rows for milestone 4c's commit 2). A DM adds secrets with
 * **Add a secret**, `/secret` and **Make secret**, which moves a whole
 * list, deletes one through its bin's step and brings it back with
 * **Undo** where it stood, under a new ID with its link, and finds them after a reload. A
 * Player reads a party page whose secrets the owner seeded: the party's
 * as ordinary text, one shared with her by name in its blue frame with
 * "Shared with you", and nothing of one only the DMs read. A DM sees each
 * secret's label, one that reaches past its page says so, the 101st
 * secret and a secret past 64 KiB are refused with their words. A DM made
 * a Player loses the copy of a DM page this device kept, with the words,
 * and keeps the copy of their own only-me page, and a DM's copy that
 * holds a secret stays byte for byte through a preview. Each state passes
 * the layout checks at 320, 360, 390, 768 and 1,280 px, sideways overflow,
 * cut breadcrumbs and, on a phone, targets under 44 px, and every page
 * records each `securitypolicyviolation` and console error, which the last
 * test fails on.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };
const SIZES: readonly Size[] = [{ width: 320, height: 640, phone: true }, { width: 360, height: 740, phone: true }, PHONE, { width: 768, height: 1024, phone: false }, LAPTOP];

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];
const seenViolations: string[] = [];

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

const RECORD_VIOLATIONS = `
  window.__violations = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI + " " + (e.sample || "")));
`;

async function newContext(size: Size, account: TestAccount): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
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
  await shots.take(page, `m4c2-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) {
    // A link inside a sentence is as tall as its line, as WCAG 2.5.8 allows for inline links.
    const inline = await page.locator(".hoard-editor a, .hoard-body a").allTextContents();
    const small = (await checkTargets(page)).filter((p) => !inline.some((text) => p.startsWith(`<a> "${text.trim().slice(0, 40)}"`)));
    assert.deepEqual(small, [], `${name} at ${size.width} px`);
  }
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
  return fetch(server.origin + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Response): Promise<void> {
  if (!res.ok) throw new Error(`${res.url} answered ${res.status}: ${await res.text()}`);
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

async function accountId(account: TestAccount): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
  return rows[0]!.id;
}

const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const secretNode = (id: string, text: string) => ({ type: "secret", attrs: { id }, content: [para(text)] });

/** A DM's document saved as the editor saves it, so the server splits it and anchors each secret itself. */
async function saveDocument(account: TestAccount, campaignId: string, pageId: string, content: unknown[]): Promise<void> {
  const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [pageId]);
  await ok(await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/body`, { baseRev: rows[0]!.body_rev, saveId: randomUUID(), doc: { type: "doc", content }, newLinks: {} }));
}

/**
 * A stored secret's audience, written as the owner, since a DM's saves make
 * only secrets only they read.
 */
async function reveal(pageId: string, id: string, audience: "party" | "chosen", readers: string[] = []): Promise<void> {
  const { rowCount } = await db.query("update page_secrets set audience = $3, readers = $4 where page_id = $1 and id = $2", [pageId, id, audience, readers]);
  assert.equal(rowCount, 1);
}

async function storedSecrets(pageId: string): Promise<Array<{ id: string; audience: string; text: string }>> {
  const { rows } = await db.query<{ id: string; audience: string; body: unknown }>("select id, audience, body from page_secrets where page_id = $1 order by at, place", [pageId]);
  return rows.map((r) => ({ id: r.id, audience: r.audience, text: JSON.stringify(r.body) }));
}

async function storedBody(pageId: string): Promise<string> {
  const { rows } = await db.query<{ body: unknown }>("select body from pages where id = $1", [pageId]);
  return JSON.stringify(rows[0]?.body ?? null);
}

function editorOf(page: Page): Locator {
  return page.getByRole("textbox", { name: "Page text" });
}

async function editorReady(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

async function saved(page: Page): Promise<void> {
  await sleep(50);
  await waitFor("Saved", async () => (await status(page)).startsWith("Saved"), 20_000);
}

/** Where the editor's cursor stands: inside a secret, in the page's own text, or nowhere in the editor. */
async function cursorIn(page: Page): Promise<"secret" | "body" | null> {
  return page.evaluate(() => {
    type El = { closest(selector: string): unknown };
    const node = (globalThis as unknown as { getSelection(): { anchorNode: { parentElement: El | null } | null } | null }).getSelection()?.anchorNode ?? null;
    const at = node === null ? null : ((node as unknown as El).closest === undefined ? node.parentElement : (node as unknown as El));
    if (at === null || at.closest(".ProseMirror") === null) return null;
    return at.closest(".hoard-secret") === null ? "body" : "secret";
  });
}

/** A secret's frame by its label, as a screen reader names it. */
function secretNamed(page: Page, label: string): Locator {
  return page.getByRole("group", { name: `Secret: ${label}`, exact: true });
}

/** The label each frame shows, once the editor has drawn it and not only the body that stands there before, which draws its own. */
async function labelsShown(page: Page): Promise<string[]> {
  await page.locator(".ProseMirror .hoard-secret").first().waitFor();
  return page.locator(".ProseMirror .hoard-secret:not(.hoard-secret-plain) > div:first-child").evaluateAll((els) => els.map((e) => (e as unknown as { innerText: string }).innerText.trim()));
}

/** What this device keeps of its copies, each record's text by key. */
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

async function copyHolds(page: Page, text: string): Promise<boolean> {
  return Object.values(await records(page)).some((r) => !r.includes('"edits":null') && r.includes(text));
}

/** A DM and their campaign with a Player, Bree, and a page to link to. */
async function world(): Promise<{ id: string; dm: TestAccount; bree: TestAccount; corin: TestAccount; viewer: TestAccount }> {
  await clearLoopbackLimits();
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const bree = await signedUpAccount(server, { displayName: "Bree" });
  const corin = await signedUpAccount(server, { displayName: "Corin" });
  const viewer = await signedUpAccount(server, { displayName: "Vale" });
  const campaign = await newCampaign(server, dm, longCampaignName());
  await addMember(campaign.id, bree.email, "player");
  await addMember(campaign.id, corin.email, "player");
  await addMember(campaign.id, viewer.email, "viewer");
  return { id: campaign.id, dm, bree, corin, viewer };
}

describe("secrets in a DM's page", () => {
  for (const size of SIZES) {
    test(`a DM adds secrets with Add a secret, /secret and Make secret, deletes one and undoes it with its link, and finds them after a reload, at ${size.width} px`, async () => {
      const w = await world();
      const salt = await newPage(w.dm, w.id, "place", "Saltmere");
      const made = await newPage(w.dm, w.id, "person", `Mira Vell ${size.width}`);
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await editorReady(page);
        await editorOf(page).focus();
        await page.keyboard.type("Opening line.");

        // Add a secret: an empty one at the end, only you, with the cursor in it.
        await press(size, page.getByRole("button", { name: "Add a secret", exact: true }));
        const first = secretNamed(page, "Only you").first();
        await first.waitFor();
        await page.keyboard.type("The harbormaster is a spy. See @Salt");
        await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /Saltmere/ }).waitFor();
        await page.keyboard.press("Enter");
        await first.locator("a.hoard-mention-link", { hasText: "Saltmere" }).waitFor();
        await layoutOk(page, size, "secret-added");

        // /secret, after the block that holds the cursor.
        await press(size, page.getByRole("button", { name: "Add text", exact: true }));
        await page.keyboard.type("/secret");
        await page.getByRole("listbox", { name: "Blocks" }).getByRole("option", { name: "Secret", exact: true }).waitFor();
        await layoutOk(page, size, "slash-secret");
        await page.keyboard.press("Enter");
        await waitFor("a second secret", async () => (await secretNamed(page, "Only you").count()) === 2 || null);
        await waitFor("the cursor in the second secret", async () => (await cursorIn(page)) === "secret" || null);
        await page.keyboard.type("A second secret.");
        await secretNamed(page, "Only you").filter({ hasText: "A second secret." }).waitFor();

        // Make secret on part of a list moves the whole list. Each step waits for the state the next one needs, the
        // cursor in a new line outside every secret and then the list typed whole, since a busy machine can land a key
        // before the editor has moved the cursor there, and Make secret is on only for text selected outside a secret.
        await press(size, page.getByRole("button", { name: "Add text", exact: true }));
        await waitFor("the cursor in a new line after the secrets", async () => (await cursorIn(page)) === "body" || null);
        await page.keyboard.type("- first item");
        await page.keyboard.press("Enter");
        await page.keyboard.type("second item");
        const second = editorOf(page).locator(":scope > ul > li", { hasText: "second item" });
        await second.waitFor();
        // Make secret is on while text is selected outside every secret, so the step waits for that state: the item's
        // last word selected and the button on. When the selection is anything else it sets it again through the
        // browser's own selection, since End does not move the cursor on every system the tests run on.
        const make = page.getByRole("button", { name: "Make secret", exact: true });
        const lastWord = () => selectText(page, second.locator("p"), "second ".length);
        await lastWord();
        await waitFor("Make secret for the selected item", async () => {
          if ((await selectedText(page)) !== "item") {
            await lastWord();
            return null;
          }
          return (await isOn(make)) || null;
        });
        await layoutOk(page, size, "make-secret");
        await press(size, make);
        await waitFor("a third secret", async () => (await secretNamed(page, "Only you").count()) === 3 || null);
        const listed = secretNamed(page, "Only you").nth(2);
        assert.equal(await listed.locator("li").count(), 2, "the list moved whole");
        assert.equal(await editorOf(page).locator(":scope > ul").count(), 0, "no list left outside the secret");
        await saved(page);
        const three = await storedSecrets(made.id);
        assert.deepEqual(
          three.map((s) => s.audience),
          ["dms", "dms", "dms"],
        );
        assert.ok(!(await storedBody(made.id)).includes("spy"), "a secret's text is no part of the public body");
        const spy = three.find((s) => s.text.includes("spy"))!;
        const { rows: links } = await db.query<{ source_secret: string | null; target_page_id: string | null }>("select source_secret, target_page_id from page_links where source_page_id = $1", [made.id]);
        assert.deepEqual(links, [{ source_secret: spy.id, target_page_id: salt.id }], "the mention's row is the secret's");

        // Delete secret, by the bin on its line and the step that opens, then Undo where the secret stood.
        const spyFrame = secretNamed(page, "Only you").filter({ hasText: "The harbormaster is a spy." });
        await spyFrame.scrollIntoViewIfNeeded();
        const above = await spyFrame.boundingBox();
        await press(size, spyFrame.getByRole("button", { name: "Delete secret", exact: true }));
        await spyFrame.getByText("Delete this secret? Its reveal history goes with it.", { exact: true }).waitFor();
        await layoutOk(page, size, "delete-secret-step");
        await holdClock(page);
        await press(size, spyFrame.getByRole("group", { name: "Delete this secret? Its reveal history goes with it." }).getByRole("button", { name: "Delete secret", exact: true }));
        const deleted = page.getByRole("status").filter({ hasText: "Secret deleted." });
        // The second tap of a double tap, on the Undo that has just come up.
        await press(size, deleted.getByRole("button", { name: "Undo", exact: true }));
        await sleep(200);
        assert.equal(await deleted.isVisible(), true, "it undoes nothing");
        await pastDoubleTap(page);
        await page.clock.resume();
        assert.equal(await page.getByText("The harbormaster is a spy.").count(), 0);
        await layoutOk(page, size, "secret-deleted");
        const instead = await deleted.boundingBox();
        assert.ok(above && instead && Math.abs(above.y - instead.y) <= 1, `the line stands where the secret did: ${JSON.stringify([above, instead])}`);
        await saved(page);
        await waitFor("the secret deleted", async () => !(await storedSecrets(made.id)).some((s) => s.id === spy.id) || null);
        assert.equal((await storedSecrets(made.id)).length, 2);

        await press(size, deleted.getByRole("button", { name: "Undo", exact: true }));
        const back = secretNamed(page, "Only you").filter({ hasText: "The harbormaster is a spy." });
        await back.locator("a.hoard-mention-link", { hasText: "Saltmere" }).waitFor();
        await saved(page);
        await waitFor("three secrets again", async () => (await storedSecrets(made.id)).length === 3 || null);
        const restored = (await storedSecrets(made.id)).find((s) => s.text.includes("spy"))!;
        assert.notEqual(restored.id, spy.id, "Undo brings it back under a new ID");
        assert.equal(restored.audience, "dms");
        const { rows: relinked } = await db.query<{ source_secret: string | null; target_page_id: string | null }>("select source_secret, target_page_id from page_links where source_page_id = $1 and detached_at is null", [made.id]);
        assert.deepEqual(relinked, [{ source_secret: restored.id, target_page_id: salt.id }], "its link comes back as a new link of the new secret");
        await layoutOk(page, size, "secret-restored");

        // A reload reads them back, each in its frame.
        await page.reload();
        await editorReady(page);
        await waitFor("three secrets read", async () => (await secretNamed(page, "Only you").count()) === 3 || null);
        await secretNamed(page, "Only you").filter({ hasText: "A second secret." }).waitFor();
        await editorOf(page).getByText("Opening line.").waitFor();
      } finally {
        await done(context);
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a DM sees each secret's audience, one past the page says so, and the 101st and a secret past 64 KiB are refused with their words, at ${size.width} px`, async () => {
      const w = await world();
      const made = await newPage(w.dm, w.id, "lore", "Saltmere plots");
      const [tides, bells, big] = [randomUUID(), randomUUID(), randomUUID()];
      await saveDocument(w.dm, w.id, made.id, [para("Opening line."), secretNode(tides, "Only Bree knows the tide tables."), secretNode(bells, "The party heard the bells."), secretNode(big, "Soon too big.")]);
      await reveal(made.id, tides, "chosen", [await accountId(w.bree)]);
      await reveal(made.id, bells, "party");
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await editorReady(page);
        const chosen = secretNamed(page, "Shared with Bree");
        await chosen.getByText("Bree sees this once Bree can read the page.", { exact: true }).waitFor();
        await secretNamed(page, "The party sees this").getByText("The party sees this once the party can read the page.", { exact: true }).waitFor();
        await layoutOk(page, size, "secret-labels");

        // A page of 100 secrets takes no 101st.
        const full = await newPage(w.dm, w.id, "lore", "Saltmere's hundred");
        await saveDocument(w.dm, w.id, full.id, [para("Opening line."), ...Array.from({ length: 100 }, (_, i) => secretNode(randomUUID(), `Secret ${i}`))]);
        await page.goto(`${server.origin}/c/${w.id}/pages/${full.id}`);
        await editorReady(page);
        assert.equal(await page.getByRole("group", { name: /^Secret: / }).count(), 100);
        await press(size, page.getByRole("button", { name: "Add a secret", exact: true }));
        await page.getByRole("status").filter({ hasText: /^This page holds 100 secrets, the most a page may hold\.$/ }).waitFor();
        assert.equal(await page.getByRole("group", { name: /^Secret: / }).count(), 100);
        await layoutOk(page, size, "secrets-full");

        // A secret past 64 KiB, as one stored before the bound was, stops the next save with its size.
        await db.query("update page_secrets set body = $3::jsonb, ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where page_id = $1 and id = $2", [made.id, big, JSON.stringify({ type: "doc", content: [para("x".repeat(66 * 1024))] })]);
        await page.goto(`${server.origin}/c/${w.id}/pages/${made.id}`);
        await editorReady(page);
        await press(size, editorOf(page).getByText("Opening line."));
        await page.keyboard.type(" Edited.");
        await page.getByText(/^This secret is [\d.]+ KiB, over the 64 KiB a secret may hold\.$/).waitFor();
        await layoutOk(page, size, "secret-too-big");
      } finally {
        await done(context);
      }
    });
  }
});

describe("a reader's secrets", () => {
  for (const size of SIZES) {
    test(`a Player reads the party's secret as ordinary text, one shared with her in its frame, and nothing of one only the DMs read, at ${size.width} px`, async () => {
      const w = await world();
      const made = await newPage(w.dm, w.id, "lore", "The Drowned Bells");
      const [heard, mark, plan] = [randomUUID(), randomUUID(), randomUUID()];
      await saveDocument(w.dm, w.id, made.id, [
        para("Everyone reads this."),
        secretNode(heard, "The party learned the bells ring at dusk."),
        secretNode(mark, "Bree alone saw the bell keeper's mark."),
        secretNode(plan, "The DM's own plan for the flood."),
        para("And this."),
      ]);
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" }));
      await reveal(made.id, heard, "party");
      await reveal(made.id, mark, "chosen", [await accountId(w.bree)]);
      const bree = await open(size, `/c/${w.id}/pages/${made.id}`, w.bree);
      try {
        await bree.page.getByRole("heading", { level: 1, name: "The Drowned Bells" }).waitFor();
        await bree.page.getByText("The party learned the bells ring at dusk.").waitFor();
        const shared = secretNamed(bree.page, "Shared with you");
        await shared.getByText("Bree alone saw the bell keeper's mark.").waitFor();
        assert.deepEqual(await labelsShown(bree.page), ["Shared with you"]);
        const frame = await shared.boundingBox();
        const next = await bree.page.getByText("And this.", { exact: true }).boundingBox();
        assert.ok(frame && next && next.y - (frame.y + frame.height) >= 8, "the paragraph after the frame stands apart from its border");
        const frames = await bree.page.getByRole("group", { name: /^Secret: / }).evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
        assert.deepEqual(frames, ["Secret: Shared with you"], "the party's secret has no frame, and the DMs' none at all");
        const html = await bree.page.content();
        for (const gone of ["The DM's own plan for the flood.", plan, "Delete secret", "Add a secret"]) assert.ok(!html.includes(gone), `${gone} reaches Bree`);
        const text = (await bree.page.locator("main").first().innerText()).replace(/\s+/g, " ");
        const at = ["Everyone reads this.", "The party learned the bells ring at dusk.", "Shared with you", "Bree alone saw the bell keeper's mark.", "And this."].map((t) => text.indexOf(t));
        assert.ok(at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1]!)), `in the document's order: ${at.join(", ")}`);
        await layoutOk(bree.page, size, "reader-secrets");
      } finally {
        await done(bree.context);
      }
      const corin = await open(size, `/c/${w.id}/pages/${made.id}`, w.corin);
      try {
        await corin.page.getByText("The party learned the bells ring at dusk.").waitFor();
        const html = await corin.page.content();
        for (const gone of ["Bree alone saw", "The DM's own plan", mark, plan]) assert.ok(!html.includes(gone), `${gone} reaches Corin`);
        assert.deepEqual(await labelsShown(corin.page), []);
        assert.equal(await corin.page.getByRole("group", { name: /^Secret: / }).count(), 0);
      } finally {
        await done(corin.context);
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a DM who can't edit the page, in a second tab or an archived campaign, reads who sees each secret, at ${size.width} px (MEMBERS-FIRST-OPUS-1)`, async () => {
      const w = await world();
      const made = await newPage(w.dm, w.id, "lore", "The Drowned Bells");
      const [heard, mark, plan] = [randomUUID(), randomUUID(), randomUUID()];
      await saveDocument(w.dm, w.id, made.id, [para("Opening line."), secretNode(heard, "The bells ring at dusk."), secretNode(mark, "Bree saw the keeper's mark."), secretNode(plan, "The plan for the flood.")]);
      await reveal(made.id, heard, "party");
      await reveal(made.id, mark, "chosen", [await accountId(w.bree)]);
      const labels = ["The party sees this", "Shared with Bree", "Only you"];
      const path = `/c/${w.id}/pages/${made.id}`;
      const { context, page: first } = await open(size, path, w.dm);
      try {
        await editorReady(first);
        assert.deepEqual(await labelsShown(first), labels, "in the tab that edits");
        const second = await openPage(context, path);
        await second.getByText("This page is open for editing in another tab.").waitFor();
        assert.deepEqual(await labelsShown(second), labels, "in a second tab");
        assert.equal(await second.locator(".hoard-secret button").count(), 0, "as words, not as a control");
        await layoutOk(second, size, "second-tab-secrets");
        await second.close();
        await db.query("update campaigns set archived_at = now() where id = $1", [w.id]);
        await first.reload();
        await first.getByText("This campaign is archived", { exact: false }).first().waitFor();
        assert.deepEqual(await labelsShown(first), labels, "in an archived campaign");
        await layoutOk(first, size, "archived-secrets");
      } finally {
        await done(context);
      }
    });
  }
});

describe("a former DM's copies, and a preview", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`a DM made a Player loses the copy of a DM page with the words, and keeps the copy of their own only-me page, at ${size.width} px`, async () => {
      const w = await world();
      // Wren was a Player with notes of her own, and is a DM now.
      const wren = await signedUpAccount(server, { displayName: "Wren" });
      await addMember(w.id, wren.email, "player");
      const notes = await newPage(wren, w.id, "character", "Wren's notes");
      await db.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [w.id, await accountId(wren)]);
      const plans = await newPage(w.dm, w.id, "lore", "The flood plans");
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${plans.id}/audience`, { audience: "party" }));
      const context = await newContext(size, wren);
      try {
        // Her own page's saves fail, so its copy stays on the device.
        await context.route(`**/pages/${notes.id}/body`, (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
        const mine = await openPage(context, `/c/${w.id}/pages/${notes.id}`);
        await editorReady(mine);
        await editorOf(mine).focus();
        await mine.keyboard.type("My own words.");
        await waitFor("the only-me copy", () => copyHolds(mine, "My own words.") || null);
        assert.ok(!Object.values(await records(mine)).some((r) => r.includes("My own words.") && r.includes('"dm":true')), "her own page's copy is not a DM page's");
        await mine.close();
        // The DM page is written offline, and the tab closed before it is online again.
        const plansTab = await openPage(context, `/c/${w.id}/pages/${plans.id}`);
        await editorReady(plansTab);
        await context.setOffline(true);
        await editorOf(plansTab).focus();
        await plansTab.keyboard.type("A DM's words.");
        await press(size, plansTab.getByRole("button", { name: "Add a secret", exact: true }));
        await plansTab.keyboard.type("A DM's secret.");
        await waitFor("the DM page's copy", () => copyHolds(plansTab, "A DM's secret.") || null);
        assert.ok(Object.values(await records(plansTab)).some((r) => r.includes("A DM's secret.") && r.includes('"dm":true')), "the copy is marked as a DM page's");
        await plansTab.close();
        // Another DM makes Wren a Player while she is away.
        await db.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [w.id, await accountId(wren)]);
        await context.setOffline(false);
        const page = await openPage(context, `/c/${w.id}/pages/${plans.id}`);
        await page.getByText("You're not a DM here any more, so your unsaved changes to this page were deleted from this device.", { exact: true }).waitFor({ timeout: 20_000 });
        await waitFor("the DM page's copy deleted", async () => !(await copyHolds(page, "A DM's")) || null);
        assert.equal(await page.getByText(/A DM's (words|secret)\./).count(), 0, "nothing of the DM's document shows");
        assert.equal(await page.getByRole("button", { name: "Copy my text" }).count(), 0);
        await layoutOk(page, size, "former-dm");
        assert.ok(!(await storedBody(plans.id)).includes("A DM's words."), "nothing of the copy was sent");
        assert.ok(await copyHolds(page, "My own words."), "her own page's copy stays");
        await page.reload();
        await page.getByRole("heading", { level: 1, name: "The flood plans" }).waitFor();
        await sleep(500);
        assert.equal(await page.getByText(/You're not a DM here any more/).count(), 0, "the words show once");
      } finally {
        await done(context);
      }
    });
  }

  test("a DM's copy that holds a secret stays byte for byte through a preview, and the DM's view says nothing was deleted (OPUS-27)", async () => {
    const w = await world();
    const made = await newPage(w.dm, w.id, "lore", "The flood plans");
    const other = await newPage(w.dm, w.id, "lore", "The bell tower");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" }));
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await editorReady(page);
      // Saves fail for now, so the copies keep the DM's documents, their secrets included.
      await page.route("**/body", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
      // Another DM page's copy, as a tab of this DM would have left it, which no previewed answer may take.
      await waitFor("the epoch", () => page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch") !== null || null));
      await page.evaluate(
        ([pageId, record]) => {
          const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
          const epoch = JSON.parse(storage.getItem("hoard.epoch") ?? "null") as { account: string };
          storage.setItem(`hoard.draft.${epoch.account}.${pageId}`, JSON.stringify({ v: 1, holder: "seeded", edits: record }));
        },
        [other.id, { campaign: w.id, title: "The bell tower", at: Date.now(), ackRev: 0, pending: null, body: { type: "doc", content: [para("Tower words."), secretNode(randomUUID(), "The tower's secret.")] }, newLinks: {}, props: null, kept: [], lines: [], stuck: "conflict", dm: true }] as const,
      );
      await editorOf(page).focus();
      await page.keyboard.type("Open words.");
      await press(LAPTOP, page.getByRole("button", { name: "Add a secret", exact: true }));
      await page.keyboard.type("Kept in a secret.");
      await waitFor("the copy", () => copyHolds(page, "Kept in a secret.") || null);
      await sleep(500);
      const before = await records(page);
      await press(LAPTOP, page.getByRole("button", { name: "Page actions" }));
      await press(LAPTOP, page.getByRole("button", { name: "Preview as", exact: true }));
      const list = page.getByRole("group", { name: "Preview as" });
      await press(LAPTOP, list.getByRole("button", { name: "Preview as Bree", exact: true }));
      await page.getByRole("region", { name: "Preview" }).waitFor();
      await page.getByRole("heading", { level: 1, name: "The flood plans" }).waitFor();
      await sleep(1_000);
      assert.equal(await page.getByText("Kept in a secret.").count(), 0, "the preview shows Bree's page");
      assert.deepEqual(await records(page), before, "the copy is as it was");
      await press(LAPTOP, page.getByRole("region", { name: "Preview" }).getByRole("button", { name: "Back to DM view" }));
      await editorOf(page).getByText("Kept in a secret.").waitFor();
      assert.ok(await copyHolds(page, "Kept in a secret."));
      assert.ok(await copyHolds(page, "The tower's secret."), "the other DM page's copy stays too");
      assert.equal(await page.getByText(/You're not a DM here any more/).count(), 0);
      await page.unrouteAll({ behavior: "ignoreErrors" });
    } finally {
      await done(context);
    }
  });
});

/** Each link row of a page: its handle, the secret that holds it, its target, and whether it is detached. */
async function linkRows(pageId: string): Promise<Array<{ id: string; secret: string | null; target: string | null; detached: boolean }>> {
  const { rows } = await db.query<{ id: string; source_secret: string | null; target_page_id: string | null; detached: boolean }>(
    "select id, source_secret, target_page_id, detached_at is not null as detached from page_links where source_page_id = $1 order by id",
    [pageId],
  );
  return rows.map((r) => ({ id: r.id, secret: r.source_secret, target: r.target_page_id, detached: r.detached }));
}

type TextNode = { textContent: string | null };
type DomRange = { setStart(node: TextNode, offset: number): void; setEnd(node: TextNode, offset: number): void };
type Dom = { createTreeWalker(root: unknown, show: number): { nextNode(): TextNode | null }; createRange(): DomRange; getSelection(): { removeAllRanges(): void; addRange(range: DomRange): void } | null };

/**
 * Selects the text of `target` from `from` to `to` characters, or to its
 * end, through the browser's own selection, which the editor reads as it
 * reads a pointer's. Home and End do not move the cursor on every system
 * the browser tests run on, so keys alone cannot say which block they
 * selected.
 */
async function selectText(page: Page, target: Locator, from = 0, to: number | null = null): Promise<void> {
  await editorOf(page).focus();
  await target.evaluate(
    (el, [start, end]) => {
      const dom = (globalThis as unknown as { document: Dom }).document;
      const walker = dom.createTreeWalker(el, 4);
      const nodes: TextNode[] = [];
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) nodes.push(n);
      const at = (offset: number): [TextNode, number] => {
        let left = offset;
        for (const n of nodes) {
          const length = (n.textContent ?? "").length;
          if (left <= length) return [n, left];
          left -= length;
        }
        const last = nodes[nodes.length - 1]!;
        return [last, (last.textContent ?? "").length];
      };
      const range = dom.createRange();
      range.setStart(...at(start));
      range.setEnd(...at(end ?? Number.MAX_SAFE_INTEGER));
      const selection = dom.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    },
    [from, to] as const,
  );
}

/** Whether a button of the bar has something to do. One that has nothing stays in its place, `aria-disabled`. */
async function isOn(button: Locator): Promise<boolean> {
  return (await button.getAttribute("aria-disabled")) !== "true";
}

/** The text of the browser's selection. */
function selectedText(page: Page): Promise<string> {
  return page.evaluate(() => (globalThis as unknown as { getSelection(): { toString(): string } | null }).getSelection()?.toString() ?? "");
}

/** Selects a public block's text and presses **Make secret** once it is on for it. */
async function makeSecretOf(size: Size, page: Page, text: string): Promise<void> {
  const make = page.getByRole("button", { name: "Make secret", exact: true });
  const block = editorOf(page).locator(":scope > p", { hasText: text });
  // Make secret may be on already for a selection an earlier step left, or the editor may put that one back as it takes
  // the focus again, so the button goes only once the browser's selection is this block's text.
  await selectText(page, block);
  await waitFor(`Make secret for "${text}"`, async () => {
    await sleep(100);
    const selected = await page.evaluate(() => (globalThis as unknown as { getSelection(): { toString(): string } | null }).getSelection()?.toString() ?? "");
    if (selected.trim() === text.trim() && (await isOn(make))) return true;
    await selectText(page, block);
    return null;
  });
  const before = await page.getByRole("group", { name: /^Secret: / }).count();
  await press(size, make);
  await waitFor("one more secret", async () => (await page.getByRole("group", { name: /^Secret: / }).count()) === before + 1 || null);
  await secretNamed(page, "Only you").filter({ hasText: text }).waitFor();
}

/** Enter inside the page link of the page's first line, between "Saltmere" and " Road". */
async function splitLink(page: Page): Promise<void> {
  const line = editorOf(page).locator(":scope > p", { hasText: "Ask at Saltmere Road" });
  await selectText(page, line, "Ask at Saltmere".length, "Ask at Saltmere".length);
  await sleep(100);
  await page.keyboard.press("Enter");
  await editorOf(page).locator(":scope > p", { hasText: "Road at dawn." }).waitFor();
  await editorOf(page).locator(":scope > p", { hasText: /^Ask at Saltmere$/ }).waitFor();
}

describe("one page link in two secrets", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`Enter inside a page link, or Link over two lines, then Make secret on each part saves, the later secret's part under a handle of its own, and the next save makes no other row (M4C4-ASTRA-09, B4-FABLE-14), at ${size.width} px`, async () => {
      const w = await world();
      const salt = await newPage(w.dm, w.id, "place", "Saltmere");
      const made = await newPage(w.dm, w.id, "lore", `Harbor road ${size.width}`);
      const handle = randomUUID();
      const linked = { type: "paragraph", content: [{ type: "text", text: "Ask at " }, { type: "text", text: "Saltmere Road", marks: [{ type: "pageLink", attrs: { link: handle } }] }, { type: "text", text: " at dawn." }] };
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [linked] }, newLinks: { [handle]: salt.id } }));
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await editorReady(page);
        await editorOf(page).locator("a.hoard-page-link", { hasText: "Saltmere Road" }).waitFor();
        // Enter between "Saltmere" and " Road": both lines keep the link's handle.
        await splitLink(page);
        await makeSecretOf(size, page, "Ask at Saltmere");
        await makeSecretOf(size, page, "Road at dawn.");
        await saved(page);
        const [first, second] = await storedSecrets(made.id);
        assert.ok(first !== undefined && second !== undefined && first.text.includes("Ask at") && second.text.includes(" at dawn."), "two secrets, in order");
        const renewed = renewedHandle(handle, second.id);
        assert.ok(first.text.includes(handle) && second.text.includes(renewed) && !second.text.includes(handle), "the second secret's part holds a handle of its own");
        const rows = [
          { id: handle, secret: first.id, target: salt.id, detached: false },
          { id: renewed, secret: second.id, target: salt.id, detached: false },
        ].sort((a, b) => a.id.localeCompare(b.id));
        assert.deepEqual(await linkRows(made.id), rows, "the second part is a link of its own to Saltmere");
        const later = secretNamed(page, "Only you").filter({ hasText: "Road at dawn." });
        assert.equal(await later.locator("a.hoard-page-link", { hasText: "Road" }).count(), 1, "and it shows as a link");
        await layoutOk(page, size, "split-link-secrets");
        // A second save sends the same handle: no row more, none detached.
        await selectText(page, later.locator("p", { hasText: "Road at dawn." }), " Road at dawn.".length, " Road at dawn.".length);
        await sleep(100);
        await page.keyboard.type(" Bring a lamp.");
        await saved(page);
        await waitFor("the second save", async () => (await storedSecrets(made.id)).some((s) => s.text.includes("Bring a lamp.")) || null);
        assert.deepEqual(await linkRows(made.id), rows, "the second save made no other row");

        // Link over two lines, then Make secret on each.
        const gates = await newPage(w.dm, w.id, "lore", `Gates ${size.width}`);
        await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${gates.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [para("North gate"), para("South gate")] }, newLinks: {} }));
        await page.goto(`${server.origin}/c/${w.id}/pages/${gates.id}`);
        await editorReady(page);
        await selectText(page, editorOf(page));
        await sleep(100);
        await press(size, page.getByRole("button", { name: "Link", exact: true }));
        await page.getByRole("combobox", { name: "Address or page" }).fill("Saltmere");
        await page.getByRole("listbox", { name: "Pages" }).getByRole("option", { name: /Saltmere/ }).waitFor();
        await press(size, page.getByRole("button", { name: "Save link" }));
        await waitFor("both lines linked", async () => (await editorOf(page).locator("a.hoard-page-link").count()) === 2 || null);
        await page.getByRole("combobox", { name: "Address or page" }).waitFor({ state: "hidden" });
        await makeSecretOf(size, page, "North gate");
        await makeSecretOf(size, page, "South gate");
        await saved(page);
        const [north, south] = await storedSecrets(gates.id);
        const gateRows = await linkRows(gates.id);
        assert.equal(gateRows.length, 2);
        const kept = gateRows.find((r) => r.secret === north!.id)!;
        assert.deepEqual(
          gateRows.find((r) => r.secret === south!.id),
          { id: renewedHandle(kept.id, south!.id), secret: south!.id, target: salt.id, detached: false },
          "the later secret's line is a link of its own to Saltmere",
        );
        assert.equal(kept.target, salt.id);
        await layoutOk(page, size, "linked-lines-secrets");
      } finally {
        await done(context);
      }
    });
  }

  test("the device's copy of a page whose link was split into two secrets offline sends once the device is online (B4-FABLE-19)", async () => {
    const w = await world();
    const salt = await newPage(w.dm, w.id, "place", "Saltmere");
    const made = await newPage(w.dm, w.id, "lore", "Harbor road offline");
    const handle = randomUUID();
    const linked = { type: "paragraph", content: [{ type: "text", text: "Ask at " }, { type: "text", text: "Saltmere Road", marks: [{ type: "pageLink", attrs: { link: handle } }] }, { type: "text", text: " at dawn." }] };
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [linked] }, newLinks: { [handle]: salt.id } }));
    const context = await newContext(LAPTOP, w.dm);
    try {
      const page = await openPage(context, `/c/${w.id}/pages/${made.id}`);
      await editorReady(page);
      await editorOf(page).locator("a.hoard-page-link", { hasText: "Saltmere Road" }).waitFor();
      await context.setOffline(true);
      await splitLink(page);
      await makeSecretOf(LAPTOP, page, "Ask at Saltmere");
      await makeSecretOf(LAPTOP, page, "Road at dawn.");
      await waitFor("the offline status", async () => (await status(page)) === "Offline, saved on this device" || null);
      await waitFor("the copy with both secrets", async () => Object.values(await records(page)).some((r) => r.includes(" at dawn.") && (r.match(/"type":"secret"/g) ?? []).length === 2) || null);
      await page.close();
      assert.equal((await storedSecrets(made.id)).length, 0, "nothing was sent offline");
      // The app starts again online, on the campaign's home, and the copy goes.
      await context.setOffline(false);
      const home = await openPage(context, `/c/${w.id}`);
      await waitFor("the copy sent", async () => (await storedSecrets(made.id)).length === 2 || null, 30_000);
      const [first, second] = await storedSecrets(made.id);
      const renewed = renewedHandle(handle, second!.id);
      assert.deepEqual(
        await linkRows(made.id),
        [
          { id: handle, secret: first!.id, target: salt.id, detached: false },
          { id: renewed, secret: second!.id, target: salt.id, detached: false },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
      await waitFor("the copy deleted", async () => !Object.values(await records(home)).some((r) => r.includes(" at dawn.") && !r.includes('"edits":null')) || null);
    } finally {
      await done(context);
    }
  });
});

test("no page broke the Content Security Policy or logged an error", () => {
  assert.deepEqual(seenViolations, []);
  const errors = consoles.flatMap((c) => c.errors).filter((e) => !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED|503/.test(e));
  assert.deepEqual(errors, []);
});
