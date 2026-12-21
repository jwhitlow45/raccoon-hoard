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
 * step, and a Status only they see with **Add a value only you see**,
 * while keeping the real name and its Status in their own view. A Player
 * reads the alias in the page and in a mention of it, and the party's
 * Status, and never the real name. **Remove alias** after its step gives
 * every reader the real name back. An alias with no room to change the
 * links to the page is refused in words naming that page, and a mention
 * whose page isn't available holds the save until the DM removes it. Each
 * state passes the layout checks at 390 and 1,280 px, and every page
 * records each `securitypolicyviolation` and console error, which the
 * last test fails on.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };
const SIZES: readonly Size[] = [PHONE, LAPTOP];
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
  const mira = await newPage(dm, campaign.id, "person", `Mira Vell ${size.width}`);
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

    test(`an alias with no room to change the links to the page is refused in words that name it, storing nothing, at ${size.width} px`, async () => {
      const w = await world(size);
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

test("no page broke the Content Security Policy or logged an error", () => {
  assert.deepEqual(seenViolations, []);
  const errors = consoles.flatMap((c) => c.errors).filter((e) => !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED|503/.test(e));
  assert.deepEqual(errors, []);
});
