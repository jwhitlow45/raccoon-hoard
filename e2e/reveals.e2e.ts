import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Route } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { asShown } from "../server/fixtures/asShown.ts";
import { REVEAL_WORDS } from "../client/lib/revealWords.ts";
import { SECRET_WORDS } from "../client/lib/secretWords.ts";
import { valueWords } from "../client/lib/valueWords.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, aliasOf, detailsOf, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, draws, E2E_PORT, holdClock, launchChrome, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkOverlaps, checkSideways, checkTargets } from "./layout.ts";
import { lookFromAnotherTab } from "./lookScreens.ts";

/**
 * Revealing a secret, a real name and a field's value, and hiding each
 * again, in the browser (docs/design/m4-audiences.md, sections 5.9, 5.12
 * and 8, Appendix C, and section 12's Flows end to end and Narrow screens
 * rows for milestone 4c's commit 4). A DM reads the words that count the
 * page's items by audience, reveals a secret, the real name and a Status
 * only they see from their labels, each through the page's picker with its
 * own heading and words, and Bree reads exactly those, while Corin reads
 * none. **Only you** in the picker hides the real name again and **Undo**
 * beside its label brings the reveal back. A reveal to a Player who cannot read the
 * page yet says so. **Who knows what** lists each item with its page. A
 * secret the party reads lays out as its blocks would with no secret,
 * in the editor and in the body drawn without it (M4C2-SEC-03), and a
 * stored secret the editor's document left out comes back with a line
 * (M4C2-SEC-06). Each state passes the layout checks at 320, 360, 390, 768
 * and 1,280 px, with an 80-character title and a 40-character display name.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };
const SIZES: readonly Size[] = [{ width: 320, height: 640, phone: true }, { width: 360, height: 740, phone: true }, PHONE, { width: 768, height: 1024, phone: false }, LAPTOP];
const ALIAS = "The Harbormaster";
/** A display name of 40 characters, which every line that names a Player must hold. */
const LONG_NAME = "Bree Ashworth-Lantern of the Tidewater K";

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

/** Opens `path` in a new context, `before` running on the context first, as a route that holds or fails a request. */
async function open(size: Size, path: string, account: TestAccount, before?: (context: BrowserContext) => Promise<unknown>): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  await context.addInitScript(RECORD_VIOLATIONS);
  await before?.(context);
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

async function layoutOk(page: Page, size: Size, name: string, opts: { fullPage?: boolean } = {}): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m4c4-${name}-${size.width}`, opts);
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

/** Changes the audience of a page or an item of it, from what a DM's screen would show of it now. */
async function change(account: TestAccount, campaignId: string, pageId: string, body: object): Promise<void> {
  const { page } = (await (await api(account, "GET", `/api/campaigns/${campaignId}/pages/${pageId}`)).json()) as { page: PageAnswer };
  await ok(await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/audience`, asShown(page, body)));
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

/** The name of what has the focus, as its label gives it. */
const focusedName = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label"));

const pickerOf = (page: Page) => page.getByRole("dialog");

async function editorReady(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

/** What a person's DM-only parts are now, as the owner reads them. */
async function audiences(pageId: string): Promise<Array<[string, string]>> {
  const { rows } = await db.query<{ what: string; audience: string }>(
    "select 'secret' as what, audience from page_secrets where page_id = $1 union all select part, audience from page_true_values where page_id = $1 order by 1",
    [pageId],
  );
  return rows.map((r) => [r.what, r.audience]);
}

/**
 * A DM, Bree and Corin as Players, and a party person with an
 * 80-character real name behind an alias, a Status only the DMs see, and
 * a secret only the DMs read among her open text.
 */
async function world(size: Size) {
  await clearLoopbackLimits();
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const bree = await signedUpAccount(server, { displayName: LONG_NAME });
  const corin = await signedUpAccount(server, { displayName: "Corin" });
  const campaign = await newCampaign(server, dm, longCampaignName());
  await addMember(campaign.id, bree.email, "player");
  await addMember(campaign.id, corin.email, "player");
  const mira = await newPage(dm, campaign.id, "person", `Mira Vell ${size.width}, Harbormaster of Saltmere, Keeper of the Lamps on the Long Pier and the Old Wall`.slice(0, 80));
  const secret = randomUUID();
  const doc = { type: "doc", content: [paragraph("She keeps the harbor's ledgers."), { type: "secret", attrs: { id: secret }, content: [paragraph("The ledgers are forged.")] }, paragraph("Ask her at dawn.")] };
  await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/body`, { baseRev: 0, saveId: randomUUID(), doc }));
  await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/properties`, { fields: { status: "alive" } }));
  await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/properties`, { alias: ALIAS, trueValues: { status: "dead" } }));
  await ok(await api(dm, "POST", `/api/campaigns/${campaign.id}/pages/${mira.id}/audience`, { audience: "party" }));
  const ids = await db.query<{ id: string; display_name: string }>("select id, display_name from users where email = any($1)", [[bree.email, corin.email]]);
  const idOf = (who: TestAccount) => ids.rows.find((r) => r.display_name === who.displayName)!.id;
  return { id: campaign.id, dm, bree, corin, mira, real: mira.title, secret, breeId: idOf(bree), corinId: idOf(corin) };
}

/** The lines that the counts under the page's boxes stand in: how far each reaches, and how far in from the column's edge its first sign stands. */
async function countLines(page: Page): Promise<Array<{ top: number; bottom: number; edge: number }>> {
  const boxes = await page.getByText(/^Only you: /).evaluate((words) => {
    type Box = { top: number; bottom: number; left: number };
    type Drawn = { parentElement: Drawn; children: ArrayLike<Drawn>; getBoundingClientRect(): Box; querySelector(selector: string): Drawn };
    const line = (words as unknown as Drawn).parentElement.parentElement.parentElement;
    const column = line.parentElement.getBoundingClientRect().left;
    return Array.from(line.children, (group) => {
      const { top, bottom } = group.getBoundingClientRect();
      return { top: Math.round(top), bottom: Math.round(bottom), edge: Math.round(group.querySelector("svg").getBoundingClientRect().left - column) };
    });
  });
  return boxes.filter((box, i) => i === 0 || box.top !== boxes[i - 1]!.top);
}

/** Once a read of the page's history is answered, or refused, and the page has drawn with it. */
async function historyRead(page: Page): Promise<void> {
  await waitFor("the page's history", async () => (await page.evaluate(() => (globalThis as unknown as { performance: { getEntriesByType(type: string): Array<{ name: string }> } }).performance.getEntriesByType("resource").some((read) => read.name.endsWith("/history")))) || null);
  await draws(page);
}

/** What the picker of a page that only its DM reads says of the page's history. */
async function pageHistorySays(page: Page, size: Size, words: string): Promise<void> {
  await press(size, page.getByRole("button", { name: /^Who sees this page: / }));
  const picker = pickerOf(page);
  await picker.getByText(`Now: only you. ${words}`, { exact: true }).waitFor();
  await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
  await picker.waitFor({ state: "hidden" });
}

/** The label of a page's part, a secret, the real name or a value, which opens its picker. */
const labelOf = (within: Locator, item: string) => within.getByRole("button", { name: new RegExp(`^Who sees ${item}: `) });

/** Waits until the open picker says that Bree reads the item and who shared it, or tells what is on the page in its place. */
async function saysSharedNow(page: Page): Promise<void> {
  try {
    await pickerOf(page).getByText(new RegExp(`^Now: ${LONG_NAME} and you\\. Shared .* ·\\sby Ash$`)).waitFor();
  } catch (err) {
    const [pickers, labels] = [await pickerOf(page).allInnerTexts(), await page.getByRole("button", { name: /^Who sees / }).evaluateAll((all) => (all as unknown as Array<{ getAttribute(n: string): string | null }>).map((el) => el.getAttribute("aria-label")))];
    throw new Error(`${pickers.length === 0 ? "no picker is open" : `the picker says ${JSON.stringify(pickers)}`}, the page has ${labels.join(", ")}, and the focus is on ${await focusedName(page)}`, { cause: err });
  }
}

/**
 * An item's label once it says that somebody besides the DMs sees the item.
 * A press before that opens a picker with the audience before, or lands
 * under the label: on a phone the counts under the title take another line
 * with the change, and all under them comes down.
 */
const onceShared = (label: Locator) => label.and(label.page().getByRole("button", { name: /^(?!.*: Only (you|the DMs))/ }));

/** Hides an item from everyone in its picker, from the label that opens it. */
async function hide(size: Size, label: Locator, from: string): Promise<void> {
  await press(size, onceShared(label));
  const picker = pickerOf(label.page());
  await press(size, picker.getByText(/^Only (you|the DMs)$/));
  await press(size, picker.getByRole("button", { name: `Hide from ${from}`, exact: true }));
  await picker.waitFor({ state: "hidden" });
}

/** Picks Chosen players and Bree in the open picker. */
async function pickBree(size: Size, picker: Locator): Promise<void> {
  await press(size, picker.getByText("Chosen players", { exact: true }));
  await press(size, picker.getByText(LONG_NAME, { exact: true }));
}

describe("revealing and hiding again", () => {
  for (const size of SIZES) {
    test(`a DM reveals a secret, the real name and a Status to Bree, who reads exactly those while Corin reads none, then hides the real name again and undoes it, at ${size.width} px`, async () => {
      const w = await world(size);
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        // Words under the title say what is only hers (Appendix C).
        for (const words of ["Only you: 1 secret, 1 value", valueWords.forPlayers(ALIAS)]) await dm.page.getByText(words, { exact: true }).first().waitFor();
        await layoutOk(dm.page, size, "counts");
        assert.deepEqual(await checkOverlaps(dm.page), [], `the counts at ${size.width} px`);
        assert.equal((await countLines(dm.page)).length, 1);

        // The secret, from its label.
        const frame = dm.page.getByRole("group", { name: "Secret: Only you" });
        await press(size, labelOf(frame, "this secret"));
        const picker = pickerOf(dm.page);
        await picker.getByRole("heading", { name: "Who sees this secret" }).waitFor();
        await pickBree(size, picker);
        await picker.getByText(`${LONG_NAME} sees it the next time ${LONG_NAME} opens a page or comes back to the app.`, { exact: false }).waitFor();
        await layoutOk(dm.page, size, "reveal-secret-picker", { fullPage: false });
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.waitFor({ state: "hidden" });
        await dm.page.getByRole("status").filter({ hasText: `Shared with ${LONG_NAME}.` }).waitFor();
        const shared = dm.page.getByRole("group", { name: `Secret: Shared with ${LONG_NAME}` });
        await shared.waitFor();
        // Undo and the bin stand beside a label too long for a phone's row, never under it.
        const row = await Promise.all([labelOf(shared, "this secret"), shared.getByRole("button", { name: /^Undo: / }), shared.getByRole("button", { name: SECRET_WORDS.deleteSecret, exact: true })].map((button) => button.boundingBox()));
        for (const [i, box] of row.entries()) {
          const before = row[i - 1];
          if (i > 0) assert.ok(before && box && Math.abs(before.y + before.height / 2 - (box.y + box.height / 2)) <= 1 && before.x + before.width <= box.x, `one line, in order: ${JSON.stringify(row)}`);
        }
        await dm.page.getByText(`${LONG_NAME}: 1 secret`, { exact: true }).waitFor();
        // One group for each audience, which stands on the next line whole where the first has no room for it (MEMBERS-FIRST-FABLE-8).
        const lines = await countLines(dm.page);
        assert.equal(lines.length, size.width < 1024 ? 2 : 1, JSON.stringify(lines));
        for (const [i, line] of lines.entries()) {
          assert.equal(line.edge, 0, `each line starts with a sign on the column's edge: ${JSON.stringify(lines)}`);
          if (i > 0) assert.equal(line.top - lines[i - 1]!.bottom, 4, `close lines: ${JSON.stringify(lines)}`);
        }
        await layoutOk(dm.page, size, "reveal-secret-done");

        // The real name and the Status, from their labels.
        const card = await aliasOf(dm.page, (box) => press(size, box));
        await press(size, labelOf(card, "the real name"));
        await picker.getByRole("heading", { name: "Who sees this name" }).waitFor();
        await picker.getByText(w.real, { exact: true }).waitFor();
        await pickBree(size, picker);
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.waitFor({ state: "hidden" });
        // A name as long as they come ends in an ellipsis in the alias's card, with Undo beside it.
        await layoutOk(dm.page, size, "reveal-name-done");
        const panel = await detailsOf(dm.page, (line) => press(size, line));
        await press(size, labelOf(panel, "Status"));
        await picker.getByRole("heading", { name: "Who sees this value" }).waitFor();
        await picker.getByText("Status: Dead", { exact: true }).waitFor();
        await pickBree(size, picker);
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.waitFor({ state: "hidden" });
        await panel.getByLabel(`Status, shared with ${LONG_NAME}`, { exact: true }).waitFor();
        await waitFor("every item shared with Bree", async () => JSON.stringify(await audiences(w.mira.id)) === JSON.stringify([["secret", "chosen"], ["status", "chosen"], ["title", "chosen"]]) || null);
        await layoutOk(dm.page, size, "revealed-rows");
      } finally {
        await done(dm.context);
      }

      // Bree reads the secret with its blue frame, the real name and the Status only some read. Corin reads none.
      const bree = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.bree);
      try {
        await bree.page.getByRole("heading", { level: 1, name: w.real }).waitFor();
        await bree.page.getByRole("group", { name: "Secret: Shared with you" }).filter({ hasText: "The ledgers are forged." }).waitFor();
        await bree.page.locator("main").first().getByText("Dead", { exact: true }).first().waitFor();
        await layoutOk(bree.page, size, "player-revealed");
      } finally {
        await done(bree.context);
      }
      const corin = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.corin);
      try {
        await corin.page.getByRole("heading", { level: 1, name: ALIAS }).waitFor();
        await sleep(300);
        const text = (await corin.page.locator("main").first().textContent()) ?? "";
        assert.ok(!text.includes(w.real) && !text.includes("forged") && !text.includes("Dead"), "Corin reads none of what was shown to Bree");
      } finally {
        await done(corin.context);
      }

      // Only you in the real name's picker hides it again, and Undo beside its label brings the reveal back.
      const again = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const card = await aliasOf(again.page, (box) => press(size, box));
        const label = labelOf(card, "the real name");
        await press(size, label);
        const picker = pickerOf(again.page);
        await press(size, picker.getByText("Only you", { exact: true }));
        await picker.getByText(/remember/).waitFor();
        await layoutOk(again.page, size, "hide-again-picker", { fullPage: false });
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
        await waitFor("the focus back on the label", async () => (await focusedName(again.page)) === `Who sees the real name: Shared with ${LONG_NAME}` || null);
        await hide(size, label, LONG_NAME);
        await again.page.getByRole("status").filter({ hasText: `Hidden from ${LONG_NAME}.` }).waitFor();
        await waitFor("the real name only the DMs'", async () => (await audiences(w.mira.id)).some(([what, a]) => what === "title" && a === "dms") || null);
        await layoutOk(again.page, size, "hidden-again");
        await press(size, card.getByRole("button", { name: /^Undo: / }));
        await again.page.getByRole("status").filter({ hasText: "The real name is back as it was." }).waitFor();
        // The label says who sees it once the page is read again, a moment after the change is answered.
        await waitFor("the focus on the label that Undo stood beside", async () => (await focusedName(again.page)) === `Who sees the real name: Shared with ${LONG_NAME}` || null);
        await waitFor("the real name Bree's again", async () => (await audiences(w.mira.id)).some(([what, a]) => what === "title" && a === "chosen") || null);
        // Who sees it since that Undo, and under it the reveal and the hide before.
        await press(size, onceShared(labelOf(card, "the real name")));
        await saysSharedNow(again.page);
        await press(size, picker.getByRole("button", { name: "Earlier changes", exact: true }));
        await picker.getByRole("list", { name: "History" }).getByRole("listitem").nth(1).waitFor();
        await layoutOk(again.page, size, "item-history", { fullPage: false });
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
      } finally {
        await done(again.context);
      }
    });

    test(`a reveal to a Player who cannot read the page yet says so, and Who knows what lists each item with its page, at ${size.width} px`, async () => {
      const w = await world(size);
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/audience`, { audience: "dms" }));
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        const frame = dm.page.getByRole("group", { name: "Secret: Only you" });
        await press(size, labelOf(frame, "this secret"));
        const picker = pickerOf(dm.page);
        await pickBree(size, picker);
        await picker.getByText(`${LONG_NAME} can't read this page yet, so ${LONG_NAME} sees this once you share the page.`, { exact: true }).waitFor();
        await layoutOk(dm.page, size, "reveal-not-yet", { fullPage: false });
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.waitFor({ state: "hidden" });
        await dm.page.getByText(`${LONG_NAME} sees this once ${LONG_NAME} can read the page.`, { exact: true }).waitFor();

        // Opened again, it says who reads the secret now, whatever its own audience says.
        const secret = { kind: "secret", id: w.secret };
        const notYet = `${LONG_NAME} can't read this page yet, so ${LONG_NAME} sees this once you share the page.`;
        const party = "Not every player can read this page yet, so each sees this once you share the page with them.";
        for (const [page, item, label, now] of [
          [null, null, `Shared with ${LONG_NAME}`, `Now: only you. ${notYet}`],
          [{ audience: "dms" }, { audience: "party" }, "The party sees this", `Now: only you. ${party}`],
          [{ audience: "chosen", readers: [w.breeId] }, { audience: "party" }, "The party sees this", `Now: ${LONG_NAME} and you. ${party}`],
          [{ audience: "chosen", readers: [w.breeId] }, { audience: "chosen", readers: [w.breeId, w.corinId] }, `Shared with ${LONG_NAME} and Corin`, `Now: ${LONG_NAME} and you. Corin can't read this page yet, so Corin sees this once you share the page.`],
        ] as const) {
          for (const body of [page, item && { ...item, item: secret }]) if (body !== null) await change(w.dm, w.id, w.mira.id, body);
          if (page !== null) await dm.page.reload();
          const shown = dm.page.getByRole("group", { name: `Secret: ${label}`, exact: true });
          await press(size, labelOf(shown, "this secret"));
          await picker.getByText(now, { exact: true }).waitFor();
          await layoutOk(dm.page, size, `reveal-now-${label.replaceAll(/[^A-Za-z]+/g, "-").toLowerCase().slice(0, 24)}-${page === null ? "own" : page.audience}`, { fullPage: false });
          await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
          await picker.waitFor({ state: "hidden" });
        }

        // A value and the real name say it as the secret does, while the page is only the DMs'.
        await change(w.dm, w.id, w.mira.id, { audience: "dms" });
        for (const item of [{ kind: "field", key: "status" }, { kind: "title" }]) await change(w.dm, w.id, w.mira.id, { audience: "chosen", readers: [w.breeId], item });
        const once = `${LONG_NAME} sees this once ${LONG_NAME} can read the page.`;
        const parts = async () => [await aliasOf(dm.page, (line) => press(size, line)), await detailsOf(dm.page, (line) => press(size, line))];
        await dm.page.reload();
        for (const part of await parts()) await part.getByText(once, { exact: true }).waitFor();
        await layoutOk(dm.page, size, "values-not-yet");
        await change(w.dm, w.id, w.mira.id, { audience: "party" });
        await dm.page.reload();
        for (const part of await parts()) {
          await part.getByRole("button", { name: /^Who sees .*: Shared with / }).waitFor();
          assert.equal(await part.getByText(once, { exact: true }).count(), 0);
        }
      } finally {
        await done(dm.context);
      }
      // Shared with Bree, the page and its secret are hers, and so is the real name once it is shown to her.
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/audience`, { audience: "chosen", readers: [w.breeId] }));
      await change(w.dm, w.id, w.mira.id, { audience: "chosen", readers: [w.breeId], item: { kind: "title" } });
      const knows = await open(size, `/c/${w.id}/who-knows-what`, w.dm);
      try {
        await press(size, knows.page.getByRole("button", { name: new RegExp(`^${LONG_NAME}`) }).first());
        await knows.page.getByText("Secret: The ledgers are forged.", { exact: true }).waitFor();
        await knows.page.getByText("Real name", { exact: true }).waitFor();
        await layoutOk(knows.page, size, "who-knows-items");
      } finally {
        await done(knows.context);
      }
    });
  }
});

describe("a secret the DM just made", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`opens its picker once it is saved, with no read of the page between, and the words under the title count it (B4-FABLE-1), at ${size.width} px`, async () => {
      const w = await world(size);
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        // The save's answer alone gives the new secret its audience: no read of the page goes from here to the picker.
        const pagePath = `/api/campaigns/${w.id}/pages/${w.mira.id}`;
        let reads = 0;
        dm.page.on("request", (request) => {
          if (request.method() === "GET" && new URL(request.url()).pathname === pagePath) reads += 1;
        });
        await press(size, dm.page.getByRole("button", { name: SECRET_WORDS.addSecret, exact: true }));
        await dm.page.keyboard.type("The lamps are signals.");
        const made = dm.page.getByRole("group", { name: "Secret: Only you" }).filter({ hasText: "The lamps are signals." });
        await made.waitFor();
        await waitFor("Saved", async () => (await status(dm.page)).startsWith("Saved") || null, 20_000);
        await dm.page.getByText("Only you: 2 secrets, 1 value", { exact: true }).first().waitFor();
        await press(size, labelOf(made, "this secret"));
        const picker = pickerOf(dm.page);
        await picker.getByRole("heading", { name: "Who sees this secret" }).waitFor();
        assert.equal(reads, 0, "no read of the page went before its label opened");
        await pickBree(size, picker);
        await layoutOk(dm.page, size, "new-secret-picker", { fullPage: false });
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.waitFor({ state: "hidden" });
        await dm.page.getByRole("group", { name: `Secret: Shared with ${LONG_NAME}` }).filter({ hasText: "The lamps are signals." }).waitFor();
        const { rows } = await db.query<{ audience: string }>("select audience from page_secrets where page_id = $1 and body::text like '%The lamps are signals.%'", [w.mira.id]);
        assert.deepEqual(rows, [{ audience: "chosen" }]);
        await layoutOk(dm.page, size, "new-secret-revealed");
      } finally {
        await done(dm.context);
      }
    });
  }
});

describe("a widening while the page's last save waits on a conflict", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`is refused with words and changes nothing, the page's own Share too, while a hide goes at once (B4-FABLE-2), at ${size.width} px`, async () => {
      const w = await world(size);
      // The page only the DMs read, and Status the party's, so there is a page to share and a value to hide.
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/audience`, { audience: "dms" }));
      await change(w.dm, w.id, w.mira.id, { audience: "party", item: { kind: "field", key: "status" } });
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        // Another save lands first, so the editor's next one meets a conflict and waits on the DM's choice.
        const { rows } = await db.query<{ rev: number }>("select body_rev as rev from pages where id = $1", [w.mira.id]);
        const doc = { type: "doc", content: [paragraph("She keeps the harbor's ledgers and its keys."), { type: "secret", attrs: { id: w.secret }, content: [paragraph("The ledgers are forged.")] }, paragraph("Ask her at dawn.")] };
        await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/body`, { baseRev: rows[0]!.rev, saveId: randomUUID(), doc }));
        await dm.page.getByRole("textbox", { name: "Page text" }).getByText("The ledgers are forged.").click();
        await dm.page.keyboard.press("End");
        await dm.page.keyboard.type(" Or so she says.");
        await dm.page.getByText(/^This page changed somewhere else while you were writing\./).waitFor({ timeout: 20_000 });

        // A reveal of the secret the DM is editing: refused, so Bree never reads text the screen no longer shows.
        const frame = dm.page.getByRole("group", { name: "Secret: Only you" });
        await press(size, labelOf(frame, "this secret"));
        const picker = pickerOf(dm.page);
        await pickBree(size, picker);
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.getByText(REVEAL_WORDS.unsaved, { exact: true }).waitFor({ timeout: 20_000 });
        await layoutOk(dm.page, size, "reveal-unsaved", { fullPage: false });
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
        await picker.waitFor({ state: "hidden" });

        // The page's own Share is a widening too.
        await press(size, dm.page.getByRole("button", { name: "Who sees this page: Only you", exact: true }));
        await press(size, picker.getByText("The party", { exact: true }));
        await press(size, picker.getByRole("button", { name: "Share with the party", exact: true }));
        await picker.getByText("Your last changes to this page aren't saved, so it isn't shared yet.", { exact: true }).waitFor({ timeout: 20_000 });
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
        await picker.waitFor({ state: "hidden" });

        // A hide publishes nothing, so it goes at once.
        const panel = await detailsOf(dm.page);
        await hide(size, labelOf(panel, "Status"), "the party");
        await dm.page.getByRole("status").filter({ hasText: "Hidden from the party." }).waitFor();
        assert.deepEqual(await audiences(w.mira.id), [["secret", "dms"], ["status", "dms"], ["title", "dms"]]);
        const { rows: page } = await db.query<{ audience: string }>("select audience from pages where id = $1", [w.mira.id]);
        assert.deepEqual(page, [{ audience: "dms" }], "the page is only the DMs' still");
      } finally {
        await done(dm.context);
      }
    });
  }
});

describe("a page's share, and what goes out with it", () => {
  for (const size of SIZES) {
    test(`is refused once another DM shared more on the page than its picker showed, says what goes out then, and goes while that DM types (D-261225-17), at ${size.width} px`, async () => {
      const w = await world(size);
      const wren = await signedUpAccount(server, { displayName: "Wren" });
      await addMember(w.id, wren.email, "dm");
      await change(w.dm, w.id, w.mira.id, { audience: "dms" });
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      const breeReads = async () => {
        const res = await api(w.bree, "GET", `/api/campaigns/${w.id}/pages/${w.mira.id}`);
        return res.ok ? ((await res.json()) as { page: PageAnswer }).page.fields.status : res.status;
      };
      try {
        await editorReady(dm.page);
        await press(size, dm.page.getByRole("button", { name: /^Who sees this page: Only the DMs/ }));
        const picker = pickerOf(dm.page);
        await picker.getByRole("radio").first().waitFor();
        assert.equal(await picker.getByText("once they see the page").count(), 0, "nothing but the page goes out");
        // What stays is said whoever is picked, so no choice moves a row.
        const stays = picker.getByText("1 secret, the real name and 1 value stay with the DMs.", { exact: true });
        await stays.waitFor();
        const tops = async () => Promise.all((await picker.getByRole("radio").all()).map(async (radio) => Math.round((await radio.boundingBox())!.y)));
        for (const choice of [1, 2, 0]) {
          const radio = picker.getByRole("radio").nth(choice);
          // On a small phone the buttons lie over the last choice until the sheet is scrolled, which the test does itself:
          // `press()` would scroll it too, and look like a row that moved.
          await radio.evaluate((input) => input.scrollIntoView({ block: "center", behavior: "instant" }));
          const before = await tops();
          const box = (await radio.boundingBox())!;
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
          await (size.phone ? dm.page.touchscreen.tap(x, y) : dm.page.mouse.click(x, y));
          await waitFor("the choice picked", async () => (await radio.isChecked()) || null);
          assert.deepEqual([await stays.count(), await tops()], [1, before], `choice ${choice}`);
        }
        await layoutOk(dm.page, size, "share-stays", { fullPage: false });
        await change(wren, w.id, w.mira.id, { audience: "party", item: { kind: "field", key: "status" } });
        await press(size, picker.getByText("The party", { exact: true }));
        await press(size, picker.getByRole("button", { name: "Share with the party", exact: true }));
        const why = "Who sees Status changed while this was open. Check it, then share again.";
        // On a small phone the picker holds the words' room once more, hidden, at its list's end.
        const refused = dm.page.getByText(why, { exact: true }).filter({ visible: true });
        await refused.first().waitFor();
        assert.equal(await refused.count(), 1, "the page behind the picker doesn't say it too");
        assert.equal(await breeReads(), 404, "the page is still only the DMs'");
        await picker.getByText("The party: 1 value, once they see the page", { exact: true }).waitFor();
        await picker.getByText("1 secret and the real name stay with the DMs.", { exact: true }).waitFor();
        await layoutOk(dm.page, size, "share-stale", { fullPage: false });
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
        await picker.waitFor({ state: "hidden" });
        assert.equal(await refused.count(), 0, "nor once the picker is shut");
        await press(size, dm.page.getByRole("button", { name: /^Who sees this page: Only the DMs/ }));
        await press(size, picker.getByText("The party", { exact: true }));
        // The other DM types on, which no share waits for.
        const { rows } = await db.query<{ rev: number }>("select body_rev as rev from pages where id = $1", [w.mira.id]);
        const doc = { type: "doc", content: [paragraph("She keeps the harbor's ledgers, and two sets of them."), { type: "secret", attrs: { id: w.secret }, content: [paragraph("The ledgers are forged by night.")] }] };
        await ok(await api(wren, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/body`, { baseRev: rows[0]!.rev, saveId: randomUUID(), doc }));
        await press(size, picker.getByRole("button", { name: "Share with the party", exact: true }));
        await picker.waitFor({ state: "hidden" });
        await dm.page.getByRole("status").filter({ hasText: "Shared with the party." }).waitFor();
        assert.equal(await breeReads(), "dead");
      } finally {
        await done(dm.context);
      }
    });
  }

  test("takes the value the DM typed just before along, and its picker takes a press just after that value is stored (MEMBERS-FIRST-OPUS-15)", async () => {
    const w = await world(LAPTOP);
    await change(w.dm, w.id, w.mira.id, { audience: "party", item: { kind: "field", key: "status" } });
    await change(w.dm, w.id, w.mira.id, { audience: "dms" });
    const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      await editorReady(dm.page);
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      await dm.page.route("**/properties", async (route) => {
        await held;
        await route.continue();
      });
      const panel = await detailsOf(dm.page);
      await panel.getByLabel(/^Status, /).selectOption("missing");
      await dm.page.getByRole("button", { name: /^Who sees this page: Only you/ }).click();
      const picker = pickerOf(dm.page);
      await picker.getByText("The party", { exact: true }).click();
      await holdClock(dm.page);
      await pastDoubleTap(dm.page);
      // Stored and drawn at the very moment of the press.
      const stored = dm.page.waitForResponse("**/properties");
      release();
      await stored;
      await draws(dm.page);
      await picker.getByRole("button", { name: "Share with the party", exact: true }).click();
      await dm.page.clock.resume();
      await picker.waitFor({ state: "hidden", timeout: 5_000 });
      await dm.page.getByRole("status").filter({ hasText: "Shared with the party." }).waitFor();
      const res = await api(w.bree, "GET", `/api/campaigns/${w.id}/pages/${w.mira.id}`);
      assert.equal(((await res.json()) as { page: PageAnswer }).page.fields.status, "missing");
    } finally {
      await done(dm.context);
    }
  });
});

test("a reveal waits for a value only the DM sees that was refused, until the DM types the stored one back (B4-FABLE-2)", async () => {
  const w = await world(LAPTOP);
  const kestrel = await newPage(w.dm, w.id, "character", "Kestrel");
  await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${kestrel.id}/properties`, { trueValues: { class: "Rogue 3" } }));
  await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${kestrel.id}/audience`, { audience: "party" }));
  const dm = await open(LAPTOP, `/c/${w.id}/pages/${kestrel.id}`, w.dm);
  try {
    await editorReady(dm.page);
    const panel = await detailsOf(dm.page);
    const field = panel.getByLabel("Class and level, only you", { exact: true });
    const refused = panel.getByRole("status").filter({ hasText: "Use at most 200 characters." });
    await field.fill("x".repeat(201));
    // Left with the field, which sends it once, so the click on its label below moves nothing under it.
    await field.blur();
    await refused.waitFor();
    await labelOf(panel, "Class and level").click();
    const picker = pickerOf(dm.page);
    await picker.getByText("The party", { exact: true }).click();
    await picker.getByRole("button", { name: "Share with the party", exact: true }).click();
    await picker.getByText(REVEAL_WORDS.unsaved, { exact: true }).waitFor({ timeout: 20_000 });
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
    await picker.waitFor({ state: "hidden" });
    assert.deepEqual(await audiences(kestrel.id), [["class", "dms"]]);
    // Typed back to the stored value, the field shows what is stored, and the reveal goes.
    await field.fill("Rogue 3");
    await field.blur();
    await labelOf(panel, "Class and level").click();
    await picker.getByText("The party", { exact: true }).click();
    await picker.getByRole("button", { name: "Share with the party", exact: true }).click();
    await picker.waitFor({ state: "hidden" });
    await waitFor("the value the party's", async () => JSON.stringify(await audiences(kestrel.id)) === JSON.stringify([["class", "party"]]) || null);
  } finally {
    await done(dm.context);
  }
});

describe("a list of Other names only the DM sees", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`reveals to Bree from its label, hides again and undoes, with its history, and Bree reads it only while it is hers (M4C4-ASTRA-08), at ${size.width} px`, async () => {
      const w = await world(size);
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { trueValues: { other_names: ["Mira the Quiet"] }, trueNamesBase: [] }));
      const namesAudience = async () => (await audiences(w.mira.id)).find(([what]) => what === "other_names")?.[1];
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        const panel = await detailsOf(dm.page);
        await panel.getByRole("list", { name: "Other names, only you" }).getByText("Mira the Quiet", { exact: true }).waitFor();
        await layoutOk(dm.page, size, "other-names-only");
        await press(size, labelOf(panel, "Other names"));
        const picker = pickerOf(dm.page);
        await picker.getByText("Other names: Mira the Quiet", { exact: true }).waitFor();
        await pickBree(size, picker);
        await press(size, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
        await picker.waitFor({ state: "hidden" });
        await panel.getByRole("list", { name: `Other names, shared with ${LONG_NAME}` }).waitFor();
        await waitFor("the list Bree's", async () => (await namesAudience()) === "chosen" || null);
        await layoutOk(dm.page, size, "other-names-revealed");

        // Hidden again, then Undo brings the reveal back.
        await hide(size, labelOf(panel, "Other names"), LONG_NAME);
        await waitFor("the list the DMs' again", async () => (await namesAudience()) === "dms" || null);
        await press(size, panel.getByRole("button", { name: /^Undo: / }));
        await dm.page.getByRole("status").filter({ hasText: "Other names is back as it was." }).waitFor();
        await waitFor("the list Bree's again", async () => (await namesAudience()) === "chosen" || null);
        // Its history in the picker: the Undo, which says who sees it now, and the reveal and the hide before it.
        await press(size, onceShared(labelOf(panel, "Other names")));
        await saysSharedNow(dm.page);
        await press(size, picker.getByRole("button", { name: "Earlier changes", exact: true }));
        await picker.getByRole("list", { name: "History" }).getByRole("listitem").nth(1).waitFor();
        assert.equal(await picker.getByRole("list", { name: "History" }).getByRole("listitem").count(), 2);
        await layoutOk(dm.page, size, "other-names-history", { fullPage: false });
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
      } finally {
        await done(dm.context);
      }
      const bree = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.bree);
      try {
        await bree.page.locator("main").first().getByText("Mira the Quiet", { exact: true }).waitFor();
      } finally {
        await done(bree.context);
      }
      const corin = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.corin);
      try {
        await corin.page.getByRole("heading", { level: 1, name: ALIAS }).waitFor();
        await sleep(300);
        assert.ok(!((await corin.page.locator("main").first().textContent()) ?? "").includes("Mira the Quiet"), "Corin reads no Other name shown to Bree");
      } finally {
        await done(corin.context);
      }
    });
  }
});

describe("removing a value that was shared", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`says its reveal history goes with it, in the emptied field's step and in Change type's, and a value never shared goes at once (B4-FABLE-4), at ${size.width} px`, async () => {
      const w = await world(size);
      // Status and a Location only the DMs read, each shown to the party and hidden again: only the DMs read them now, and
      // each has a history.
      const docks = await newPage(w.dm, w.id, "place", "Saltmere Docks");
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { trueValues: { location: [{ pageId: docks.id }] } }));
      for (const key of ["status", "location"]) {
        for (const audience of ["party", "dms"]) await change(w.dm, w.id, w.mira.id, { audience, item: { kind: "field", key } });
      }
      const kestrel = await newPage(w.dm, w.id, "character", "Kestrel");
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${kestrel.id}/properties`, { trueValues: { class: "Rogue 3", played_by: "Sam" } }));
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        const panel = await detailsOf(dm.page);
        // The page's history is read, which says Status was shared.
        await historyRead(dm.page);

        await press(size, dm.page.getByRole("button", { name: "Page actions", exact: true }));
        await dm.page.getByLabel("Change type", { exact: true }).selectOption("place");
        await dm.page.getByText(/Status and Location don't belong to a Place, so they're removed\. Their reveal history goes with them\.$/).waitFor();
        await layoutOk(dm.page, size, "change-type-history");
        await dm.page.getByLabel("Change type", { exact: true }).selectOption("person");
        await press(size, dm.page.getByRole("button", { name: "Page actions", exact: true }));

        // None empties the value, which removes it, so it asks first too, and Cancel shows the value again.
        const choice = panel.getByLabel("Status, only you", { exact: true });
        await choice.selectOption("");
        const step = panel.getByRole("group", { name: valueWords.removeValueStep });
        await step.getByText(valueWords.removeValueStep, { exact: true }).waitFor();
        await press(size, step.getByRole("button", { name: valueWords.cancel, exact: true }));
        await waitFor("Dead shown again", async () => (await choice.inputValue()) === "dead" || null);
        await choice.selectOption("");
        await step.getByText(valueWords.removeValueStep, { exact: true }).waitFor();
        await layoutOk(dm.page, size, "remove-value-step");
        await press(size, step.getByRole("button", { name: valueWords.cancel, exact: true }));
        await step.waitFor({ state: "hidden" });
        assert.equal(await focusedName(dm.page), "Status, only you", "Cancel gives the focus back to what asked");
        assert.deepEqual((await audiences(w.mira.id)).find(([what]) => what === "status"), ["status", "dms"], "Cancel keeps it");
        await choice.selectOption("");
        await press(size, step.getByRole("button", { name: valueWords.remove, exact: true }));
        await waitFor("Status removed", async () => !(await audiences(w.mira.id)).some(([what]) => what === "status") || null);
        // None empties a field that holds one page, which removes its value and asks the same.
        await press(size, panel.getByRole("button", { name: "Change Location, only you", exact: true }));
        await press(size, panel.getByRole("button", { name: "None, which empties Location, only you", exact: true }));
        const pagesStep = panel.getByRole("group", { name: valueWords.removeValueStep });
        await pagesStep.getByText(valueWords.removeValueStep, { exact: true }).waitFor();
        await press(size, pagesStep.getByRole("button", { name: valueWords.cancel, exact: true }));
        await pagesStep.waitFor({ state: "hidden" });
        assert.equal(await focusedName(dm.page), "Change Location, only you");
        assert.ok((await audiences(w.mira.id)).some(([what]) => what === "location"), "Cancel keeps it");
        await press(size, panel.getByRole("button", { name: "Change Location, only you", exact: true }));
        await press(size, panel.getByRole("button", { name: "None, which empties Location, only you", exact: true }));
        await press(size, pagesStep.getByRole("button", { name: valueWords.remove, exact: true }));
        await waitFor("Location removed", async () => !(await audiences(w.mira.id)).some(([what]) => what === "location") || null);
      } finally {
        await done(dm.context);
      }
      // A value never shared has no history to lose, so its emptied field takes it away. One shown and hidden again on this screen opens the step.
      const never = await open(size, `/c/${w.id}/pages/${kestrel.id}`, w.dm);
      try {
        await editorReady(never.page);
        const panel = await detailsOf(never.page);
        // The page's history is read. Only the DMs read the page, none of its changes is kept, and the campaign's history
        // was never trimmed, so it was never shared (B4-FABLE-20).
        await historyRead(never.page);
        await layoutOk(never.page, size, "not-shared-yet");
        const empty = async (name: string) => {
          const field = panel.getByRole("textbox", { name, exact: true });
          await field.fill("");
          await field.press("Enter");
        };
        await empty("Class and level, only you");
        await waitFor("Class removed", async () => !(await audiences(kestrel.id)).some(([what]) => what === "class") || null);
        assert.equal(await panel.getByText(valueWords.removeValueStep, { exact: true }).count(), 0);

        await press(size, labelOf(panel, "Played by"));
        const picker = pickerOf(never.page);
        await press(size, picker.getByText("The party", { exact: true }));
        await press(size, picker.getByRole("button", { name: "Share with the party", exact: true }));
        await picker.waitFor({ state: "hidden" });
        // The hide's answer reads the page's history again, as the item's own picker does: two reads in all.
        let histories = 0;
        never.page.on("response", (response) => {
          if (new URL(response.url()).pathname.endsWith(`/pages/${kestrel.id}/history`)) histories += 1;
        });
        await hide(size, labelOf(panel, "Played by"), "the party");
        await never.page.getByRole("status").filter({ hasText: "Hidden from the party." }).waitFor();
        await waitFor("the page's history read again", async () => histories >= 2 || null);
        await empty("Played by, only you");
        const step = panel.getByRole("group", { name: valueWords.removeValueStep });
        await press(size, step.getByRole("button", { name: valueWords.remove, exact: true }));
        await waitFor("Played by removed", async () => (await audiences(kestrel.id)).length === 0 || null);
        // Removing the value took its changes, which leaves the history whole. Once a trim has taken a change, marked here
        // as the owner as the trim marks it, the same page may have been shared before the history kept.
        await pageHistorySays(never.page, size, "Not shared yet.");
        assert.equal((await db.query("update history_bytes set trimmed = true where campaign_id = $1", [w.id])).rowCount, 1);
        await never.page.reload();
        await editorReady(never.page);
        await pageHistorySays(never.page, size, "Not shared in the history kept.");
      } finally {
        await done(never.context);
      }
    });
  }
});

describe("removing a value while the page's history cannot tell", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`asks first, in the emptied field's step and in Change type's, while the history's read is out and once it failed, and removes nothing meanwhile (M4C4-ASTRA-13), at ${size.width} px`, async () => {
      const w = await world(size);
      // Status, only the DMs', was shown to the party and hidden again: it has a history, and only the DMs read it now.
      for (const audience of ["party", "dms"]) await change(w.dm, w.id, w.mira.id, { audience, item: { kind: "field", key: "status" } });
      // Every read of the page's history waits, until the test fails it.
      const held: Route[] = [];
      let failing = false;
      const fail = (route: Route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' });
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm, (context) =>
        context.route(`**/pages/${w.mira.id}/history`, (route) => {
          if (failing) void fail(route);
          else held.push(route);
        }),
      );
      try {
        await editorReady(dm.page);
        const panel = await detailsOf(dm.page);
        const choice = panel.getByLabel("Status, only you", { exact: true });
        const step = panel.getByRole("group", { name: valueWords.removeValueStep });
        await choice.waitFor();
        await waitFor("the history's read held", () => held.length > 0 || null);
        for (const phase of ["out", "failed"] as const) {
          if (phase === "failed") {
            failing = true;
            for (const route of held.splice(0)) await fail(route);
            await historyRead(dm.page);
          }
          await press(size, dm.page.getByRole("button", { name: "Page actions", exact: true }));
          await dm.page.getByLabel("Change type", { exact: true }).selectOption("place");
          await dm.page.getByText(/Status doesn't belong to a Place, so it's removed\. Its reveal history goes with it\.$/).waitFor();
          await layoutOk(dm.page, size, `change-type-history-${phase}`);
          await dm.page.getByLabel("Change type", { exact: true }).selectOption("person");
          await press(size, dm.page.getByRole("button", { name: "Page actions", exact: true }));
          await choice.selectOption("");
          await step.getByText(valueWords.removeValueStep, { exact: true }).waitFor();
          await layoutOk(dm.page, size, `remove-value-history-${phase}`);
          await press(size, step.getByRole("button", { name: valueWords.cancel, exact: true }));
          await step.waitFor({ state: "hidden" });
          assert.deepEqual((await audiences(w.mira.id)).find(([what]) => what === "status"), ["status", "dms"], "nothing removed");
        }
        // Remove in the step still removes it.
        await choice.selectOption("");
        await press(size, step.getByRole("button", { name: valueWords.remove, exact: true }));
        await waitFor("Status removed", async () => !(await audiences(w.mira.id)).some(([what]) => what === "status") || null);
        await dm.context.unrouteAll({ behavior: "ignoreErrors" });
      } finally {
        await done(dm.context);
      }

      // A value never shared when the page was read, shown and hidden again on this screen while the reads after each
      // change are out: the history on screen holds neither change, so the emptied field asks.
      const kestrel = await newPage(w.dm, w.id, "character", "Kestrel");
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${kestrel.id}/properties`, { trueValues: { played_by: "Sam" } }));
      const later: Route[] = [];
      let reads = 0;
      const again = await open(size, `/c/${w.id}/pages/${kestrel.id}`, w.dm, (context) =>
        context.route(`**/pages/${kestrel.id}/history`, (route) => {
          // The page's first read answers, and every read after it waits.
          if (++reads === 1) void route.continue();
          else later.push(route);
        }),
      );
      try {
        await editorReady(again.page);
        const panel = await detailsOf(again.page);
        await historyRead(again.page);
        await press(size, labelOf(panel, "Played by"));
        const picker = pickerOf(again.page);
        await press(size, picker.getByText("The party", { exact: true }));
        await press(size, picker.getByRole("button", { name: "Share with the party", exact: true }));
        await picker.waitFor({ state: "hidden" });
        await hide(size, labelOf(panel, "Played by"), "the party");
        await again.page.getByRole("status").filter({ hasText: "Hidden from the party." }).waitFor();
        await waitFor("the page's history read after the hide, held", () => later.length >= 2 || null);
        const field = panel.getByRole("textbox", { name: "Played by, only you", exact: true });
        await field.fill("");
        await field.press("Enter");
        const step = panel.getByRole("group", { name: valueWords.removeValueStep });
        await step.getByText(valueWords.removeValueStep, { exact: true }).waitFor();
        await layoutOk(again.page, size, "remove-value-history-behind");
        await press(size, step.getByRole("button", { name: valueWords.cancel, exact: true }));
        assert.deepEqual(await audiences(kestrel.id), [["played_by", "dms"]], "nothing removed");
        await again.context.unrouteAll({ behavior: "ignoreErrors" });
      } finally {
        await done(again.context);
      }
    });
  }
});

test("an Undo that is refused says why beside the label, the page's, a value's, the real name's and a secret's, and the label says who sees it now", async () => {
  const w = await world(LAPTOP);
  const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
  try {
    await editorReady(dm.page);
    const picker = pickerOf(dm.page);
    const audience = `/api/campaigns/${w.id}/pages/${w.mira.id}/audience`;
    const box = dm.page.getByRole("button", { name: /^Who sees this page: / });
    const says = (words: string) => box.and(dm.page.getByRole("button", { name: `Who sees this page: ${words}`, exact: true })).waitFor();
    const hidden = dm.page.getByRole("button", { name: "Undo: Hidden from the party.", exact: true });
    await hide(LAPTOP, box, "the party");
    await hidden.waitFor();
    // Shared with Corin on another device, which this screen hasn't heard of. Undo would share it with the whole party over that.
    await ok(await api(w.dm, "POST", audience, { audience: "chosen", readers: [w.corinId] }));
    await press(LAPTOP, hidden);
    await dm.page.getByText("Who sees this page changed while this was open. Check it, then share again.", { exact: true }).waitFor();
    await says("Shared with Corin");
    await hidden.waitFor({ state: "detached" });
    await waitFor("the focus on the page's box", async () => (await box.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement)) || null);
    const { rows } = await db.query<{ audience: string; readers: string[] }>("select audience, readers from pages where id = $1", [w.mira.id]);
    assert.deepEqual(rows, [{ audience: "chosen", readers: [w.corinId] }], "the other device's choice stands");
    // The same once the screen has heard of it: there is nothing to press.
    await ok(await api(w.dm, "POST", audience, { audience: "party" }));
    await dm.page.reload();
    await editorReady(dm.page);
    await hide(LAPTOP, box, "the party");
    await hidden.focus();
    await ok(await api(w.dm, "POST", audience, { audience: "chosen", readers: [w.corinId] }));
    await dm.page.evaluate(() => {
      const { document, Event } = globalThis as unknown as { document: { dispatchEvent(e: object): void }; Event: new (type: string) => object };
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await says("Shared with Corin");
    assert.equal(await hidden.count(), 0, "no Undo beside an audience its change did not leave");
    await waitFor("the focus on the page's box again", async () => (await box.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement)) || null);
    const status = dm.page.getByRole("complementary", { name: "Properties" });
    const secret = dm.page.getByRole("group", { name: /^Secret: / });
    const items = [
      { place: status, name: "Status", item: { kind: "field", key: "status" } },
      { place: await aliasOf(dm.page), name: "the real name", item: { kind: "title" } },
      { place: secret, name: "this secret", item: { kind: "secret", id: w.secret } },
    ];
    for (const { place, name, item } of items) {
      await press(LAPTOP, labelOf(place, name));
      await pickBree(LAPTOP, picker);
      await press(LAPTOP, picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true }));
      const undo = place.getByRole("button", { name: /^Undo: / });
      await undo.waitFor();
      // Shared with everybody on another device, which this screen hasn't heard of.
      await change(w.dm, w.id, w.mira.id, { audience: "party", item });
      await press(LAPTOP, undo);
      await place.getByText(item.kind === "secret" ? REVEAL_WORDS.stale : REVEAL_WORDS.staleValue, { exact: true }).waitFor();
      await place.getByRole("button", { name: `Who sees ${name}: The party sees this`, exact: true }).waitFor();
    }
    await layoutOk(dm.page, LAPTOP, "undo-refused");
  } finally {
    await done(dm.context);
  }
});

/** Reads the page again, as a tab does that is shown again. */
const shownAgain = (page: Page) =>
  page.evaluate(() => {
    const { document, Event } = globalThis as unknown as { document: { dispatchEvent(e: object): void }; Event: new (type: string) => object };
    document.dispatchEvent(new Event("visibilitychange"));
  });

test("an Undo, and a share, never show a player a value or a real name that the screen did not show: another DM's, one written anew, the DM's own next pick and a new name (MEMBERS-FIRST-OPUS-9, MFL-SOL-06)", async () => {
  const w = await world(LAPTOP);
  const wren = await signedUpAccount(server, { displayName: "Wren" });
  await addMember(w.id, wren.email, "dm");
  const sets = async (body: Record<string, unknown>) => ok(await api(wren, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, body));
  const stored = async (part: string) => (await db.query<{ value: unknown; audience: string }>("select value, audience from page_true_values where page_id = $1 and part = $2", [w.mira.id, part])).rows[0];
  const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
  try {
    await editorReady(dm.page);
    const picker = pickerOf(dm.page);
    const panel = dm.page.getByRole("complementary", { name: "Properties" });
    const share = picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true });
    /** Shares what the label says with Bree and hides it again, which leaves **Undo**. */
    const sharesAndHides = async (place: Locator, name: string) => {
      const label = labelOf(place, name);
      await label.and(dm.page.getByRole("button", { name: /: Only the DMs/ })).waitFor();
      await press(LAPTOP, label);
      await pickBree(LAPTOP, picker);
      await press(LAPTOP, share);
      await picker.waitFor({ state: "hidden" });
      await hide(LAPTOP, label, LONG_NAME);
      const undo = place.getByRole("button", { name: `Undo: Hidden from ${LONG_NAME}.`, exact: true });
      await undo.waitFor();
      return undo;
    };
    const refused = panel.getByText(REVEAL_WORDS.staleValue, { exact: true });
    const field = (words: string) => panel.getByLabel(`Status, ${words}`, { exact: true });

    // Another DM writes another Status, which this screen hasn't heard of.
    let undo = await sharesAndHides(panel, "Status");
    await sets({ trueValues: { status: "missing" } });
    await press(LAPTOP, undo);
    await refused.waitFor();
    assert.deepEqual(await stored("status"), { value: "missing", audience: "dms" });
    await undo.waitFor({ state: "detached" });
    await waitFor("the new Status on the screen", async () => (await field("only the DMs").inputValue()) === "missing" || null);

    // Removed and written anew by the other DM.
    undo = await sharesAndHides(panel, "Status");
    await sets({ trueValues: { status: null } });
    await shownAgain(dm.page);
    await labelOf(panel, "Status").waitFor({ state: "detached" });
    await sets({ trueValues: { status: "dead" } });
    await shownAgain(dm.page);
    await labelOf(panel, "Status").waitFor();
    assert.equal(await undo.count(), 0, "no Undo beside a value that was never shared");

    // The DM's own next pick, right under a bare "Undo".
    undo = await sharesAndHides(panel, "Status");
    await field("only the DMs").selectOption("missing");
    await undo.waitFor({ state: "detached" });
    await waitFor("the pick stored", async () => (await stored("status"))?.value === "missing" || null);
    assert.equal((await stored("status"))?.audience, "dms");

    // The picker shows Missing, and another DM's Dead is stored behind it.
    await press(LAPTOP, labelOf(panel, "Status"));
    await picker.getByText("Status: Missing", { exact: true }).waitFor();
    await sets({ trueValues: { status: "dead" } });
    await pickBree(LAPTOP, picker);
    await press(LAPTOP, share);
    await picker.getByText(REVEAL_WORDS.staleValue, { exact: true }).waitFor();
    assert.deepEqual(await stored("status"), { value: "dead", audience: "dms" });
    await picker.getByText("Status: Dead", { exact: true }).waitFor();
    // What the picker shows now is what goes out.
    await press(LAPTOP, share);
    await picker.waitFor({ state: "hidden" });
    assert.deepEqual(await stored("status"), { value: "dead", audience: "chosen" });

    // The page renamed after its real name was hidden.
    undo = await sharesAndHides(await aliasOf(dm.page), "the real name");
    const title = dm.page.getByRole("textbox", { name: "Title" });
    await title.fill("Vessa the Traitor");
    await title.blur();
    await undo.waitFor({ state: "detached" });
    await waitFor("the new name stored", async () => (await stored("title"))?.value === "Vessa the Traitor" || null);
    assert.equal((await stored("title"))?.audience, "dms");
  } finally {
    await done(dm.context);
  }
});

test("a press on Share just after another DM's value took the place of the one in the picker shares nothing, and the next shares what it shows (MEMBERS-FIRST-OPUS-13)", async () => {
  const w = await world(LAPTOP);
  const wren = await signedUpAccount(server, { displayName: "Wren" });
  await addMember(w.id, wren.email, "dm");
  const stored = async () => (await db.query<{ value: unknown; audience: string }>("select value, audience from page_true_values where page_id = $1 and part = 'status'", [w.mira.id])).rows[0];
  const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
  try {
    await editorReady(dm.page);
    const picker = pickerOf(dm.page);
    await press(LAPTOP, labelOf(dm.page.getByRole("complementary", { name: "Properties" }), "Status"));
    await pickBree(LAPTOP, picker);
    await picker.getByText("Status: Dead", { exact: true }).waitFor();
    const share = picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true });
    const at = await share.boundingBox();
    // Past the moment after the picker opened, in which no press counts either.
    await holdClock(dm.page);
    await pastDoubleTap(dm.page);
    await ok(await api(wren, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { trueValues: { status: "missing" } }));
    await shownAgain(dm.page);
    await picker.getByText("Status: Missing", { exact: true }).waitFor();
    assert.deepEqual(await share.boundingBox(), at, "nothing moved that would say so");
    await press(LAPTOP, share);
    // The held clock runs a little at a time, for the timers a share that did count would wait on.
    for (let i = 0; i < 10; i++) {
      await dm.page.clock.runFor(40);
      await sleep(20);
    }
    await pastDoubleTap(dm.page);
    await sleep(300);
    assert.deepEqual(await stored(), { value: "missing", audience: "dms" });
    await press(LAPTOP, share);
    await waitFor("the press that counts", async () => {
      await dm.page.clock.runFor(50);
      return (await stored())?.audience === "chosen" || null;
    });
    assert.equal((await stored())?.value, "missing");
  } finally {
    await done(dm.context);
  }
});

test("once a picker closes, the keyboard's focus is back on the label that opened it, never the page's top (B4-FABLE-12)", async () => {
  const w = await world(LAPTOP);
  const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
  try {
    await editorReady(dm.page);
    const focused = () =>
      dm.page.evaluate(() => {
        type El = { tagName: string; getAttribute(name: string): string | null; closest(selector: string): unknown };
        const el = (globalThis as unknown as { document: { activeElement: El | null } }).document.activeElement;
        return { label: el?.getAttribute("aria-label") ?? el?.tagName ?? null, inSecret: el?.closest("[data-hoard-secret]") != null };
      });
    const frame = dm.page.getByRole("group", { name: "Secret: Only you" });
    const picker = pickerOf(dm.page);
    const openFromKeys = async () => {
      await labelOf(frame, "this secret").focus();
      await dm.page.keyboard.press("Enter");
      await picker.getByRole("heading", { name: "Who sees this secret" }).waitFor();
    };
    const back = (audience: string) => waitFor("the secret's label focused", async () => JSON.stringify(await focused()) === JSON.stringify({ label: `Who sees this secret: ${audience}`, inSecret: true }) || null);
    await openFromKeys();
    await dm.page.keyboard.press("Escape");
    // Out of the page and not just closed, or the next key, sooner than anybody's, comes before the page has heard of it.
    // By its element, since a closed dialog has no role, so by its role it is gone a moment sooner.
    await dm.page.locator("dialog").filter({ hasText: "Who sees this secret" }).waitFor({ state: "detached" });
    await back("Only you");
    // A change stored.
    await openFromKeys();
    await picker.getByText("The party", { exact: true }).click();
    await picker.getByRole("button", { name: "Share with the party", exact: true }).click();
    await picker.waitFor({ state: "hidden" });
    await back("The party sees this");
    // A value's label and the page's box, each closed with Cancel.
    await labelOf(await detailsOf(dm.page), "Status").focus();
    await dm.page.keyboard.press("Enter");
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
    await picker.waitFor({ state: "hidden" });
    await waitFor("Status's label focused", async () => (await focused()).label === "Who sees Status: Only you" || null);
    await dm.page.getByRole("button", { name: "Who sees this page: The party sees this page", exact: true }).click();
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
    await picker.waitFor({ state: "hidden" });
    await waitFor("the page's box focused", async () => (await focused()).label === "Who sees this page: The party sees this page" || null);
  } finally {
    await done(dm.context);
  }
});

test("on a small phone with larger letters two whole choices show over the picker's words and buttons, and picking one changes no height (OPUS, MEMBERS-FIRST-FABLE-12), and the list fades out over them while more of it comes (MFL-SOL-10)", async () => {
  const size = { width: 320, height: 640, phone: true };
  const w = await world(size);
  const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
  try {
    await editorReady(dm.page);
    await lookFromAnotherTab(dm.page, { scale: 130, easyFont: false });
    await press(size, labelOf(dm.page.getByRole("group", { name: "Secret: Only you" }), "this secret"));
    const picker = pickerOf(dm.page);
    await picker.getByRole("heading", { name: "Who sees this secret" }).waitFor();
    /** Where the second choice ends and the words of the pick begin, on the screen, and how tall the sheet and all it holds are. */
    const stands = () =>
      picker.evaluate((dialog) => {
        type El = { scrollHeight: number; clientHeight: number; scrollTop: number; parentElement: El; getBoundingClientRect(): { top: number; bottom: number }; querySelector(s: string): El; querySelectorAll(s: string): ArrayLike<El> };
        const el = dialog as unknown as El;
        const rows = el.querySelectorAll("fieldset > label");
        const said = Array.from(el.querySelectorAll("p[id]")).at(-1)!;
        return { choice: rows[1]!.getBoundingClientRect().bottom, words: said.getBoundingClientRect().top, said: said.getBoundingClientRect().bottom, holds: el.scrollHeight, shows: el.clientHeight };
      });
    const fades = picker.locator("[data-more]");
    await fades.waitFor();
    const before = await stands();
    assert.ok(before.choice <= before.words - 16, `two whole choices: ${JSON.stringify(before)}`);
    const cancel = (await picker.getByRole("button", { name: "Cancel", exact: true }).boundingBox())!;
    assert.ok(cancel.y + cancel.height <= size.height, `and the buttons under them: ${JSON.stringify(cancel)}`);
    await layoutOk(dm.page, size, "picker-130", { fullPage: false });
    // No press counts for a moment after it opened.
    await sleep(600);
    await press(size, picker.getByText("The party", { exact: true }));
    const share = picker.getByRole("button", { name: "Share with the party", exact: true });
    await share.waitFor();
    const after = await stands();
    assert.deepEqual([after.holds, after.shows], [before.holds, before.shows], "a longer line changes no height, so the next press counts at once");
    assert.ok(after.said <= (await share.boundingBox())!.y, `the line stands whole over the buttons: ${JSON.stringify(after)}`);
    // At its end the list stands clear of the longest words a choice can bring, and fades no more.
    await press(size, picker.getByRole("checkbox", { name: LONG_NAME, exact: true }));
    await fades.waitFor();
    await picker.evaluate((dialog) => void ((dialog as unknown as { scrollTop: number }).scrollTop = 10_000));
    await fades.waitFor({ state: "detached" });
    const last = (await picker.getByRole("checkbox", { name: "Corin", exact: true }).boundingBox())!;
    const longest = await stands();
    assert.ok(last.y + last.height <= longest.words, `Corin's row ends at ${last.y + last.height}, the words begin at ${longest.words}`);
    await press(size, share.or(picker.getByRole("button", { name: `Share with ${LONG_NAME}`, exact: true })));
    await picker.waitFor({ state: "hidden" });
  } finally {
    await done(dm.context);
  }
});

describe("a DM who cannot write the page", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`reads a value's line starting with a capital, whoever reads it (B4-FABLE-12), at ${size.width} px`, async () => {
      const w = await world(size);
      await change(w.dm, w.id, w.mira.id, { audience: "party", item: { kind: "field", key: "status" } });
      const odo = await newPage(w.dm, w.id, "person", "Odo");
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${odo.id}/properties`, { trueValues: { status: "dead" } }));
      // Archived as the owner, as the archive route's own tests are run elsewhere.
      await db.query("update campaigns set archived_at = now() where id = $1", [w.id]);
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await (await detailsOf(dm.page)).getByText("Shared with the party: Dead", { exact: true }).waitFor();
        await layoutOk(dm.page, size, "read-only-value");
        // One with no value for everybody has the field's name over it all the same.
        await dm.page.goto(new URL(`/c/${w.id}/pages/${odo.id}`, dm.page.url()).href);
        const details = await detailsOf(dm.page);
        const [name, value] = [(await details.getByText("Status", { exact: true }).boundingBox())!, (await details.getByText("Only you: Dead", { exact: true }).boundingBox())!];
        assert.ok(name.y + name.height <= value.y + 1 && value.y - name.y < 40, `the name right over its value: ${JSON.stringify([name, value])}`);
        await layoutOk(dm.page, size, "read-only-value-alone");
      } finally {
        await done(dm.context);
      }
    });
  }
});

/** Each top-level block's place under the body's top, and its height, in CSS pixels. */
/** The line over a page's text when the editor's code could not load (client/pages/PageView.tsx). */
const EDITOR_FAILED = "The editor couldn't load, so this page shows read only. Reload to edit it.";

/**
 * Reloads `tab` with the editor's code refused, and waits for the line
 * that says so, as e2e/trueValues.e2e.ts does. The body drawn while the
 * editor loads goes once its load fails, for the one under that line, so a
 * measure taken before could read an element no longer in the page.
 */
async function withoutEditor(tab: { context: BrowserContext; page: Page }): Promise<void> {
  await tab.context.route("**/assets/PageEditor-*.js", (route) => route.abort());
  await tab.page.reload();
  await tab.page.getByText(EDITOR_FAILED).waitFor();
}

async function blockPlaces(page: Page, body: Locator): Promise<Array<[string, number, number]>> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  return body.evaluate((root) => {
    type Box = { top: number; height: number };
    type El = { tagName: string; children: ArrayLike<El>; getBoundingClientRect(): Box; matches(s: string): boolean; querySelectorAll(s: string): ArrayLike<El> };
    const el = root as unknown as El;
    const top = el.getBoundingClientRect().top;
    const blocks = Array.from(el.querySelectorAll("h1, h2, h3, p, hr, ul, ol, blockquote")).filter((b) => !b.matches("li p, li ul, li ol, blockquote p, [contenteditable=false] p"));
    return blocks.map((b) => {
      const r = b.getBoundingClientRect();
      return [b.tagName, Math.round((r.top - top) * 10) / 10, Math.round(r.height * 10) / 10] as [string, number, number];
    });
  });
}

describe("a secret the party reads", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`lays out exactly as its blocks would with no secret around them, in the editor and in the body drawn without it (M4C2-SEC-03), at ${size.width} px`, async () => {
      const w = await world(size);
      const blocks = [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "The harbor" }] },
        paragraph("Tides at dawn."),
        { type: "horizontalRule" },
        { type: "bulletList", content: [{ type: "listItem", content: [paragraph("One")] }] },
        { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Ledgers" }] },
        paragraph("Kept below."),
      ];
      const open1 = await newPage(w.dm, w.id, "lore", "Open blocks");
      const inSecret = await newPage(w.dm, w.id, "lore", "Blocks in a secret");
      const secret = randomUUID();
      // A page that starts with the blocks, then one that starts with a secret holding them, both after a block too.
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${open1.id}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [...blocks, paragraph("After."), ...blocks] } }));
      await ok(
        await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${inSecret.id}/body`, {
          baseRev: 0,
          saveId: randomUUID(),
          doc: { type: "doc", content: [{ type: "secret", attrs: { id: secret }, content: blocks }, paragraph("After."), { type: "secret", attrs: { id: randomUUID() }, content: blocks }] },
        }),
      );
      for (const id of [open1.id, inSecret.id]) await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${id}/audience`, { audience: "party" }));
      const ids = (await db.query<{ id: string }>("select id from page_secrets where page_id = $1", [inSecret.id])).rows.map((r) => r.id);
      for (const id of ids) await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${inSecret.id}/audience`, { audience: "party", item: { kind: "secret", id } }));
      for (const drawn of ["editor", "body"] as const) {
        const reader = await open(size, `/c/${w.id}/pages/${open1.id}`, w.bree);
        try {
          const body = drawn === "editor" ? reader.page.locator(".hoard-editor") : reader.page.locator(".hoard-body");
          if (drawn === "body") await withoutEditor(reader);
          await body.getByText("Kept below.").first().waitFor();
          const plain = await blockPlaces(reader.page, body);
          await reader.page.goto(`${server.origin}/c/${w.id}/pages/${inSecret.id}`);
          const other = drawn === "editor" ? reader.page.locator(".hoard-editor") : reader.page.locator(".hoard-body");
          // The editor's code stays refused on this tab, so the next page draws its body without it too.
          if (drawn === "body") await reader.page.getByText(EDITOR_FAILED).waitFor();
          await other.getByText("Kept below.").first().waitFor();
          assert.equal(await other.locator(".hoard-secret-plain").count(), 2, "both secrets read as ordinary text");
          const secretPlaces = await blockPlaces(reader.page, other);
          assert.deepEqual(secretPlaces, plain, `the ${drawn} lays the secret's blocks out as the page's own`);
          await layoutOk(reader.page, size, `party-secret-${drawn}`);
        } finally {
          await done(reader.context);
        }
      }
    });
  }
});

describe("a stored secret the editor did not show", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`comes back in place with a line after the next save, and the save after that keeps it (M4C2-SEC-06), at ${size.width} px`, async () => {
      const w = await world(size);
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(dm.page);
        // Another DM's secret, stored at the page's revision this editor already has, as a save the editor's document
        // left out keeps it: the owner writes it straight in, where no route can.
        const other = randomUUID();
        await db.query(
          "insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place) values ($1, $2, $3, 'dms', $4, '\\x01', 2, 0)",
          [w.id, w.mira.id, other, JSON.stringify({ type: "doc", content: [paragraph("A secret another DM kept.")] })],
        );
        await dm.page.getByRole("textbox", { name: "Page text" }).getByText("Ask her at dawn.").click();
        await dm.page.keyboard.press("End");
        await dm.page.keyboard.type(" Bring tea.");
        await dm.page.getByText(SECRET_WORDS.keptBack(1), { exact: true }).waitFor({ timeout: 20_000 });
        await dm.page.getByRole("group", { name: "Secret: Only you" }).filter({ hasText: "A secret another DM kept." }).waitFor();
        await waitFor("Saved", async () => (await status(dm.page)).startsWith("Saved") || null, 20_000);
        await sleep(1_500);
        await waitFor("Saved", async () => (await status(dm.page)).startsWith("Saved") || null, 20_000);
        const { rows } = await db.query<{ n: number }>("select count(*)::int as n from page_secrets where page_id = $1", [w.mira.id]);
        assert.equal(rows[0]?.n, 2, "both secrets stay");
        await layoutOk(dm.page, size, "kept-back");
      } finally {
        await done(dm.context);
      }
    });
  }
});

test("no page broke the Content Security Policy or logged an error", () => {
  assert.deepEqual(seenViolations, []);
  // The body drawn without the editor shows because its test stops the editor's chunk, which the app logs.
  const errors = consoles.flatMap((c) => c.errors).filter((e) => !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|Failed to fetch dynamically imported module: \S+\/assets\/PageEditor-/.test(e));
  assert.deepEqual(errors, []);
});
