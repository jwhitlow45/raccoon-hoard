import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { valueWords } from "../client/lib/valueWords.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Aliases, values only the DMs see and names in text in the browser
 * (docs/design/m4-audiences.md, sections 5.10, 5.11 and 8, Appendix C, and
 * section 12's Flows end to end and Narrow screens rows for milestone 4c's
 * commit 3). A DM gives a person an alias with **Use an alias** after its
 * step, and a Status and a Location only they see with **Add a value
 * only you see**, while keeping the real name and its Status in their own
 * view. A Player
 * reads the alias in the page and in a mention of it, and the party's
 * Status, and never the real name. **Remove alias** after its step gives
 * every reader the real name back. An alias with no room to change the
 * links to the page is refused in words naming that page, and a mention
 * whose page isn't available holds the save until the DM removes it. Each
 * state passes the layout checks at 320, 360, 390, 768 and 1,280 px, with
 * an 80-character title, and every page
 * records each `securitypolicyviolation` and console error, which the
 * last test fails on.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };
// The narrow screens secrets.e2e.ts checks too, with an 80-character title, which the alias step names (B3-FABLE-11).
const SIZES: readonly Size[] = [{ width: 320, height: 640, phone: true }, { width: 360, height: 740, phone: true }, PHONE, { width: 768, height: 1024, phone: false }, LAPTOP];
const ALIAS = "The Harbormaster";
/** The editor's line and button for a mention that holds the save (client/lib/editorWords.ts). */
const LINK_HELD = "A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them.";
const REMOVE_LINK = "Remove link";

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

async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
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
  await shots.take(page, `m4c3-${name}-${size.width}`);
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

const panelOf = (page: Page) => page.getByRole("complementary", { name: "Properties" });
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Page text" });

async function editorReady(page: Page): Promise<void> {
  await page.getByText(/any text to edit it\. Type \/ for blocks, @ to link a page/).waitFor();
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

async function storedParts(pageId: string): Promise<string[]> {
  const { rows } = await db.query<{ part: string }>("select part from page_true_values where page_id = $1 order by part", [pageId]);
  return rows.map((r) => r.part);
}

/** A DM, Bree as a Player, a party person whose Status the party reads as Alive, and a party place that mentions her. */
async function world(size: Size) {
  await clearLoopbackLimits();
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const bree = await signedUpAccount(server, { displayName: "Bree" });
  const campaign = await newCampaign(server, dm, longCampaignName());
  await addMember(campaign.id, bree.email, "player");
  const mira = await newPage(dm, campaign.id, "person", `Mira Vell ${size.width}, Harbormaster of Saltmere, Keeper of the Lamps on the Long Pier and the Old Wall`.slice(0, 80));
  await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/properties`, { fields: { status: "alive" } }));
  const docks = await newPage(dm, campaign.id, "place", "The Docks");
  const h = randomUUID();
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: h, text: mira.title } }, { type: "text", text: " at dawn." }] }] };
  await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${docks.id}/body`, { baseRev: 0, saveId: randomUUID(), doc, newLinks: { [h]: mira.id } }));
  for (const id of [mira.id, docks.id]) await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${id}/audience`, { audience: "party" }));
  return { id: campaign.id, dm, bree, mira, docks };
}

describe("an alias and a value only you see", () => {
  for (const size of SIZES) {
    test(`a DM gives a person an alias and a Status only they see, Bree reads the alias and the party's Status, and Remove alias gives the real name back, at ${size.width} px`, async () => {
      const w = await world(size);
      const real = w.mira.title;
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = panelOf(dm.page);
        await press(size, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
        const form = panel.getByRole("group", { name: valueWords.useAnAlias });
        await form.getByLabel(valueWords.aliasLabel).fill(ALIAS);
        await form.getByText(valueWords.aliasStep(real, ALIAS), { exact: true }).waitFor();
        // The Docks links to her, so the step says its links change too, with the count the server read (B3-FABLE-7).
        await form.getByText(valueWords.linksStep(real, ALIAS, 1), { exact: true }).waitFor();
        await layoutOk(dm.page, size, "alias-step");
        await press(size, form.getByRole("button", { name: valueWords.useAlias, exact: true }));
        await dm.page.getByText(valueWords.playersSee(ALIAS), { exact: true }).first().waitFor();
        assert.equal(await dm.page.getByRole("textbox", { name: "Title" }).inputValue(), real, "the DM edits the real name");
        assert.deepEqual(await storedParts(w.mira.id), ["title"]);
        await layoutOk(dm.page, size, "alias-set");

        // The Status only the DMs see, under the party's.
        // The first field's button, Status's, described by its label.
        const add = panel.getByRole("button", { name: valueWords.addValue, exact: true }).first();
        assert.equal(await add.getAttribute("aria-describedby"), "field-status-label");
        await press(size, add);
        await panel.getByLabel("Status, only you").selectOption("dead");
        await panel.getByRole("button", { name: "Remove Status, only you", exact: true }).waitFor();
        await waitFor("the Status stored", async () => (await storedParts(w.mira.id)).includes("status") || null);
        await layoutOk(dm.page, size, "only-you-status");
      } finally {
        await done(dm.context);
      }

      // Bree reads the alias and the party's Status, in the page and in a mention of it.
      const bree = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.bree);
      try {
        await bree.page.getByRole("heading", { level: 1, name: ALIAS }).waitFor();
        const text = (await bree.page.locator("main").first().textContent()) ?? "";
        assert.ok(!text.includes(real), "Bree reads no real name");
        assert.ok(!text.includes("Dead"), "nor the Status only the DMs see");
        await layoutOk(bree.page, size, "player-alias");
        await bree.page.goto(`${server.origin}/c/${w.id}/pages/${w.docks.id}`);
        await bree.page.locator(".hoard-mention-link", { hasText: ALIAS }).first().waitFor();
        assert.ok(!((await bree.page.locator("main").first().textContent()) ?? "").includes(real));
        await layoutOk(bree.page, size, "player-mention");
      } finally {
        await done(bree.context);
      }

      // Remove alias, after its step: every reader reads the real name again.
      const again = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = panelOf(again.page);
        await press(size, panel.getByRole("button", { name: valueWords.removeAlias, exact: true }));
        const step = panel.getByRole("group", { name: valueWords.removeAlias });
        await step.getByText(valueWords.removeStep(real), { exact: true }).waitFor();
        await layoutOk(again.page, size, "remove-alias-step");
        await press(size, step.getByRole("button", { name: valueWords.removeAlias, exact: true }));
        await panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }).waitFor();
        assert.deepEqual(await storedParts(w.mira.id), ["status"]);
        assert.equal(await again.page.getByText(valueWords.playersSee(ALIAS), { exact: true }).count(), 0);
      } finally {
        await done(again.context);
      }
      const back = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.bree);
      try {
        await back.page.locator(".hoard-mention-link", { hasText: real }).first().waitFor();
      } finally {
        await done(back.context);
      }
    });

    test(`a DM gives a person a Location only they see from the page menu, beside the party's, Bree reads the party's alone, and Remove takes it away, at ${size.width} px`, async () => {
      const w = await world(size);
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { fields: { location: [{ pageId: w.docks.id }] } }));
      // A place Bree reads, so a row of the DMs' value that reached her would show as a link.
      const salt = await newPage(w.dm, w.id, "place", `Saltmere ${size.width}`);
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${salt.id}/audience`, { audience: "party" }));
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = panelOf(dm.page);
        await press(size, panel.locator('button[aria-describedby="field-location-label"]'));
        await dm.page.keyboard.type("Saltmere");
        const menu = panel.getByRole("listbox", { name: "Location, only you" });
        await press(size, menu.getByRole("option", { name: new RegExp(`^${salt.title}`) }).first());
        await panel.getByRole("button", { name: "Change Location, only you", exact: true }).waitFor();
        await panel.getByRole("link", { name: salt.title }).waitFor();
        await panel.getByRole("link", { name: "The Docks" }).first().waitFor();
        const { rows } = await db.query<{ target: string; value: string | null }>("select target_page_id as target, source_value as value from page_links where source_page_id = $1 and source_part = 'location' order by source_value nulls first", [w.mira.id]);
        assert.deepEqual(rows.map((r) => [r.target, r.value === null]), [[w.docks.id, true], [salt.id, false]], "the DMs' value has a row of its own");
        await layoutOk(dm.page, size, "only-you-location");
      } finally {
        await done(dm.context);
      }
      const bree = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.bree);
      try {
        await panelOf(bree.page).getByRole("link", { name: "The Docks" }).first().waitFor();
        assert.ok(!((await bree.page.locator("main").first().textContent()) ?? "").includes(salt.title), "Bree reads the party's Location alone");
      } finally {
        await done(bree.context);
      }
      const again = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = panelOf(again.page);
        await press(size, panel.getByRole("button", { name: `Remove ${salt.title}`, exact: true }));
        await panel.locator('button[aria-describedby="field-location-label"]').waitFor();
        assert.deepEqual(await storedParts(w.mira.id), []);
        await panel.getByRole("link", { name: "The Docks" }).first().waitFor();
      } finally {
        await done(again.context);
      }
    });

    test(`an alias with no room to change the links to the page is refused in words that name it, storing nothing, at ${size.width} px`, async () => {
      const w = await world(size);
      // The Docks' mention stored when Mira had a short name, so the alias grows it, past the 80-character title it has now.
      await db.query("update page_links set label = 'Mira', sentence = 'Ask Mira at dawn.', sentence_len = 4 where source_page_id = $1 and target_page_id = $2", [w.docks.id, w.mira.id]);
      await db.query("update pages set body = replace(body::text, $2, 'Mira')::jsonb where id = $1", [w.docks.id, w.mira.title]);
      // The DMs' budget full, as the owner records it, so the labels the alias would grow have no room.
      await db.query("update page_bytes set bytes = 68719476736 where campaign_id = $1 and owner_id is null", [w.id]);
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = panelOf(dm.page);
        await press(size, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
        const form = panel.getByRole("group", { name: valueWords.useAnAlias });
        await form.getByLabel(valueWords.aliasLabel).fill(ALIAS);
        await press(size, form.getByRole("button", { name: valueWords.useAlias, exact: true }));
        await form.getByRole("status").filter({ hasText: valueWords.noRoomForLinks(w.mira.title) }).waitFor();
        assert.deepEqual(await storedParts(w.mira.id), []);
        await layoutOk(dm.page, size, "alias-no-room");
      } finally {
        await done(dm.context);
      }
    });

    test(`a mention whose page isn't available holds the save until the DM removes it, at ${size.width} px`, async () => {
      const w = await world(size);
      const notes = await newPage(w.dm, w.id, "lore", "Notes");
      // A stored mention with no row, as a device copy from before milestone 4c's labels could leave one.
      const lost = randomUUID();
      const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "pageMention", attrs: { link: lost, text: "The old map" } }, { type: "text", text: " first." }] }] };
      await db.query("update pages set body = $2 where id = $1", [notes.id, JSON.stringify(body)]);
      const dm = await open(size, `/c/${w.id}/pages/${notes.id}`, w.dm);
      try {
        await editorReady(dm.page);
        await editorOf(dm.page).getByText("first.").click();
        await dm.page.keyboard.press("End");
        await dm.page.keyboard.type(" Then the docks.");
        const line = dm.page.getByText(LINK_HELD, { exact: true });
        await line.waitFor({ timeout: 20_000 });
        await layoutOk(dm.page, size, "link-held");
        await press(size, dm.page.getByRole("button", { name: REMOVE_LINK, exact: true }));
        await waitFor("Saved", async () => (await status(dm.page)).startsWith("Saved") || null, 20_000);
        await sleep(200);
        const { rows } = await db.query<{ body: unknown }>("select body from pages where id = $1", [notes.id]);
        const stored = JSON.stringify(rows[0]?.body);
        assert.ok(!stored.includes(lost) && stored.includes("Then the docks."), stored);
      } finally {
        await done(dm.context);
      }
    });
  }
});

type Dom = { DataTransfer: new () => { setData(type: string, data: string): void; getData(type: string): string }; ClipboardEvent: new (type: string, init: object) => unknown };
type El = { dispatchEvent(e: unknown): boolean };

/** A copy or a cut as the browser delivers one from the editor, with what the editor put on the clipboard. */
async function clip(page: Page, kind: "copy" | "cut"): Promise<{ html: string; text: string }> {
  return editorOf(page).evaluate((el, k) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer();
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent(k, { clipboardData: dt, bubbles: true, cancelable: true }));
    return { html: dt.getData("text/html"), text: dt.getData("text/plain") };
  }, kind);
}

/** A paste of the clipboard's HTML and text into the editor, as the browser delivers one. */
async function pasteInto(page: Page, data: { html: string; text: string }): Promise<void> {
  await editorOf(page).evaluate((el, d) => {
    const dom = globalThis as unknown as Dom;
    const dt = new dom.DataTransfer();
    dt.setData("text/html", d.html);
    dt.setData("text/plain", d.text);
    (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
}

/** Selects the whole text the editor holds, once it takes the page. */
async function selectAll(page: Page): Promise<void> {
  await editorReady(page);
  await editorOf(page).focus();
  await page.keyboard.press("ControlOrMeta+A");
}

async function savedNow(page: Page): Promise<void> {
  await sleep(50);
  await waitFor("Saved", async () => (await status(page)).startsWith("Saved") || null, 20_000);
  await sleep(1_300);
  await waitFor("Saved", async () => (await status(page)).startsWith("Saved") || null, 20_000);
}

/** Everything a page stores as the owner reads it: its body, its secrets and its fields. */
async function storedText(pageId: string): Promise<string> {
  const { rows } = await db.query<{ t: string }>(
    `select coalesce(p.body::text, '') || coalesce((select string_agg(s.body::text, ' ') from page_secrets s where s.page_id = p.id), '') || coalesce((select string_agg(f.value::text, ' ') from page_fields f where f.page_id = p.id), '') as t
       from pages p where p.id = $1`,
    [pageId],
  );
  return rows[0]?.t ?? "";
}

/** Bree's read of a page through the API, whole. */
async function breeReads(w: Awaited<ReturnType<typeof world>>, pageId: string): Promise<string> {
  const res = await api(w.bree, "GET", `/api/campaigns/${w.id}/pages/${pageId}`);
  assert.equal(res.status, 200);
  return res.text();
}

/** That neither Bree's read nor what the page stores holds the real name or the Status only the DMs read. */
async function nothingHidden(w: Awaited<ReturnType<typeof world>>, pageId: string): Promise<void> {
  const real = w.mira.title;
  const read = await breeReads(w, pageId);
  assert.ok(!read.includes(real) && !/dead/i.test(read), `Bree reads ${read}`);
  const stored = await storedText(pageId);
  assert.ok(!stored.includes(real) && !/dead/i.test(stored), `the page stores ${stored}`);
}

/** The world with Mira Vell's alias set and her Status only the DMs read as Dead, through the routes. */
async function hidden(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { alias: ALIAS, trueValues: { status: "dead" } }));
}

const trash = async (w: Awaited<ReturnType<typeof world>>) => ok(await api(w.dm, "DELETE", `/api/campaigns/${w.id}/pages/${w.mira.id}`));

/**
 * Names in text a DM's editor turns into words (docs/design/m4-audiences.md,
 * section 5.11, M4C3-OPUS-1, M4C3-OPUS-8): a document in an answer holds
 * each mention's stored text, the editor draws a live target's name from
 * the link map, every copy holds the stored text, and the labels a save
 * answers with set an editor opened before the alias, so no cut, paste or
 * copy the DM makes gives a party page the real name or a Status only the
 * DMs read.
 */
describe("where the alias and value controls show", () => {
  test("a DM page in the trash shows its alias and offers no alias or value control, and a promoted DM's own page offers none (B3-FABLE-2, M4C3-ASTRA-06)", async () => {
    const w = await world(LAPTOP);
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { alias: ALIAS }));
    await ok(await api(w.dm, "DELETE", `/api/campaigns/${w.id}/pages/${w.mira.id}`));
    const none = async (page: Page) => {
      const panel = panelOf(page);
      // The controls come once the page's store is made, so give them a moment to show before finding none.
      await sleep(500);
      for (const name of [valueWords.useAnAlias, valueWords.changeAlias, valueWords.removeAlias, valueWords.addValue]) {
        assert.equal(await panel.getByRole("button", { name, exact: true }).count(), 0, name);
      }
    };
    const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      await panelOf(dm.page).getByText(valueWords.playersSee(ALIAS), { exact: true }).waitFor();
      await none(dm.page);
      await layoutOk(dm.page, LAPTOP, "trashed-alias");
    } finally {
      await done(dm.context);
    }
    const own = await newPage(w.bree, w.id, "person", "Bree's notes");
    await db.query("update campaign_members m set role = 'dm' from users u where u.id = m.account_id and m.campaign_id = $1 and u.email = $2", [w.id, w.bree.email]);
    const bree = await open(LAPTOP, `/c/${w.id}/pages/${own.id}`, w.bree);
    try {
      await panelOf(bree.page).getByText("Who sees this").waitFor();
      await none(bree.page);
    } finally {
      await done(bree.context);
    }
  });
});

describe("names in text a DM's editor turns into words", () => {
  const size = LAPTOP;

  test("a cut and paste of a mention whose aliased page is in the trash stores the alias, and Bree reads no real name (M4C3-OPUS-1)", async () => {
    const w = await world(size);
    await hidden(w);
    await trash(w);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await selectAll(dm.page);
      assert.ok(!((await editorOf(dm.page).textContent()) ?? "").includes(w.mira.title), "the dead mention draws its stored text");
      const cut = await clip(dm.page, "cut");
      assert.ok(!cut.html.includes(w.mira.title) && !cut.text.includes(w.mira.title), JSON.stringify(cut));
      await pasteInto(dm.page, cut);
      await savedNow(dm.page);
      await nothingHidden(w, w.docks.id);
      assert.ok((await storedText(w.docks.id)).includes(ALIAS));
    } finally {
      await done(dm.context);
    }
  });

  test("an editor opened before the alias sets its mentions to the labels its next save answers with, so a cut and paste after the page goes to the trash stores the alias (M4C3-OPUS-8, c)", async () => {
    const w = await world(size);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await editorReady(dm.page);
      await editorOf(dm.page).locator(".hoard-mention-link", { hasText: w.mira.title }).waitFor();
      // Another DM's tab sets the alias and moves the page to the trash, while this editor holds the real name as its text.
      await hidden(w);
      await trash(w);
      // To the end of the text by keys: a click on the line could land on the mention, which is a link, as long as the title.
      await editorOf(dm.page).focus();
      await dm.page.keyboard.press("ControlOrMeta+End");
      await dm.page.keyboard.type(" Bring rope.");
      await savedNow(dm.page);
      await waitFor("the mention reads as its stored text", async () => !((await editorOf(dm.page).textContent()) ?? "").includes(w.mira.title) || null);
      await selectAll(dm.page);
      const cut = await clip(dm.page, "cut");
      assert.ok(!cut.html.includes(w.mira.title) && !cut.text.includes(w.mira.title), JSON.stringify(cut));
      await pasteInto(dm.page, cut);
      await savedNow(dm.page);
      await nothingHidden(w, w.docks.id);
      assert.ok((await storedText(w.docks.id)).includes("Bring rope."));
    } finally {
      await done(dm.context);
    }
  });

  test("a copy of a live mention holds its stored text as HTML and as plain text, never the name the editor draws, and pasted after the page goes to the trash it stores the alias (M4C3-OPUS-8, a)", async () => {
    const w = await world(size);
    await hidden(w);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await editorReady(dm.page);
      await editorOf(dm.page).locator(".hoard-mention-link", { hasText: w.mira.title }).waitFor();
      await selectAll(dm.page);
      const copied = await clip(dm.page, "copy");
      assert.ok(copied.html.includes(`data-hoard-page="${w.mira.id}"`), copied.html);
      for (const held of [copied.html, copied.text]) {
        assert.ok(held.includes(ALIAS) && !held.includes(w.mira.title) && !/dead/i.test(held), held);
      }
      await trash(w);
      // To the end of the text by keys: a click on the line could land on the mention, which is a link, as long as the title.
      await editorOf(dm.page).focus();
      await dm.page.keyboard.press("ControlOrMeta+End");
      await dm.page.keyboard.press("Enter");
      await pasteInto(dm.page, copied);
      await savedNow(dm.page);
      await selectAll(dm.page);
      const cut = await clip(dm.page, "cut");
      await pasteInto(dm.page, cut);
      await savedNow(dm.page);
      await nothingHidden(w, w.docks.id);
    } finally {
      await done(dm.context);
    }
  });

  test("a copy from the body drawn without the editor holds each mention's stored text and none of its Status words, and pasted into a party page Bree reads neither (M4C3-OPUS-8, b)", async () => {
    const w = await world(size);
    // A typed page link to her too, whose Status mark the DM reads as Dead in words for a screen reader.
    const [m, l] = [randomUUID(), randomUUID()];
    const linked = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: m, text: w.mira.title } }, { type: "text", text: " at dawn, by " }, { type: "text", text: "the harbor", marks: [{ type: "pageLink", attrs: { link: l } }] }, { type: "text", text: "." }] }] };
    const { rows: revs } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [w.docks.id]);
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.docks.id}/body`, { baseRev: revs[0]!.body_rev, saveId: randomUUID(), doc: linked, newLinks: { [m]: w.mira.id, [l]: w.mira.id } }));
    await hidden(w);
    const notes = await newPage(w.dm, w.id, "lore", "Notes");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${notes.id}/audience`, { audience: "party" }));
    // The editor's chunk fails to load, so the page shows its body drawn without the editor.
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    let copied: { html: string; text: string };
    try {
      await dm.context.route("**/assets/PageEditor-*.js", (route) => route.abort());
      await dm.page.reload();
      const body = dm.page.locator(".hoard-body").first();
      await body.locator(".hoard-mention-link", { hasText: w.mira.title }).waitFor();
      assert.equal(await body.locator(".hoard-link-mark .hoard-sr").first().textContent(), ", dead", "the DM's screen reader reads the Status only the DMs see");
      copied = await body.evaluate((el) => {
        const dom = globalThis as unknown as Dom & { getSelection(): { selectAllChildren(n: unknown): void } };
        dom.getSelection().selectAllChildren(el);
        const dt = new dom.DataTransfer();
        (el as unknown as El).dispatchEvent(new dom.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }));
        return { html: dt.getData("text/html"), text: dt.getData("text/plain") };
      });
      assert.ok(copied.html.includes(`data-hoard-page="${w.mira.id}"`), copied.html);
      for (const held of [copied.html, copied.text]) assert.ok(held.includes(ALIAS) && !held.includes(w.mira.title) && !/dead/i.test(held), held);
      assert.equal(copied.text, `Ask ${ALIAS} at dawn, by the harbor.`);
    } finally {
      await done(dm.context);
    }
    const into = await open(size, `/c/${w.id}/pages/${notes.id}`, w.dm);
    try {
      await editorReady(into.page);
      await editorOf(into.page).focus();
      await pasteInto(into.page, copied);
      await savedNow(into.page);
      await waitFor("the paste stored", async () => (await storedText(notes.id)).includes(ALIAS) || null);
      await nothingHidden(w, notes.id);
    } finally {
      await done(into.context);
    }
  });

  test("Undo of Delete secret brings a mention whose aliased page is in the trash back as the alias (M4C3-OPUS-1)", async () => {
    const w = await world(size);
    const h = randomUUID();
    const s = randomUUID();
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask at dawn." }] }, { type: "secret", attrs: { id: s }, content: [{ type: "paragraph", content: [{ type: "text", text: "Only " }, { type: "pageMention", attrs: { link: h, text: w.mira.title } }, { type: "text", text: " knows." }] }] }] };
    const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [w.docks.id]);
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.docks.id}/body`, { baseRev: rows[0]!.body_rev, saveId: randomUUID(), doc, newLinks: { [h]: w.mira.id } }));
    await hidden(w);
    await trash(w);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await editorReady(dm.page);
      const frame = dm.page.getByRole("group", { name: "Secret: Only you" }).filter({ hasText: "knows." });
      await frame.getByRole("button", { name: "Secret's menu", exact: true }).click();
      await frame.getByRole("button", { name: "Delete secret", exact: true }).click();
      await frame.getByRole("group", { name: "Delete secret" }).getByRole("button", { name: "Delete secret", exact: true }).click();
      const deleted = dm.page.getByRole("status").filter({ hasText: "Secret deleted." });
      await savedNow(dm.page);
      await deleted.getByRole("button", { name: "Undo", exact: true }).click();
      await dm.page.getByRole("group", { name: "Secret: Only you" }).filter({ hasText: "knows." }).waitFor();
      await savedNow(dm.page);
      const stored = await storedText(w.docks.id);
      assert.ok(stored.includes(`Only ${ALIAS} knows.`) && !stored.includes(w.mira.title), stored);
      await nothingHidden(w, w.docks.id);
    } finally {
      await done(dm.context);
    }
  });
});

test("no page broke the Content Security Policy or logged an error", () => {
  assert.deepEqual(seenViolations, []);
  // The body drawn without the editor shows because its test stops the editor's chunk, which the app logs.
  const errors = consoles.flatMap((c) => c.errors).filter((e) => !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED|503|Failed to fetch dynamically imported module: \S+\/assets\/PageEditor-/.test(e));
  assert.deepEqual(errors, []);
});
