import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PRESS_AGAIN_MS } from "../client/lib/pressAgain.ts";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, draws, E2E_PORT, holdClock, hurried, launchChrome, pastDoubleTap, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * **Who knows what** in the browser (docs/design/m4-audiences.md, sections
 * 5.5 and 8, Appendix C, and section 12's Flows end to end and Narrow
 * screens for commit 4). A DM opens it from the index, below Members,
 * opens Bree's list and reads what she reads now, an 80-character title
 * among them, a page shared with five chosen Players, one with a
 * 40-character display name, and one shared before the history kept, and
 * what she no longer reads, with **Share again**. **Share again** opens
 * the audience picker with her picked, whose **Share with Bree** moves the
 * page to what she reads now, and its line's **Undo** moves it back.
 * The party's list says what every Player and Viewer reads. Each state is
 * checked at 320, 360 and 390 px, by taps, and at 768 and 1,280 px, for
 * sideways overflow, cut breadcrumbs and, on the phone, targets under
 * 44 px. Then, at one width each, a double tap on **Share again** shares
 * nothing (D-261223-41), its picker opens with the right choice for a
 * page, a secret and a value, on a Player's list and the party's, a Player
 * who left meets the audience route's refusal, **Share again** built on a list another DM or a
 * departure has made stale is refused and builds on the list read again
 * (D-261207-7), a refusal that lands after the DM moved on to another
 * member's list leaves that list as it was, **Show more** goes on and
 * starts again from the top once its cursor's page is deleted, a Player
 * and a Viewer never see the index's row nor the screen at its path, and a
 * page's line with **Undo** goes with an archive and stays gone when the
 * campaign reopens (commit 3's review, OPUS-5). axe-core is not a
 * dependency of this app, so these checks and
 * the controls' accessible names, which every step finds them by, stand
 * for an automated accessibility scan. Every page records each
 * `securitypolicyviolation` and console error, which the last test fails
 * on.
 */

type Size = { width: number; height: number; phone: boolean };
const PHONE: Size = { width: 390, height: 844, phone: true };
const LAPTOP: Size = { width: 1280, height: 800, phone: false };
/** Every width section 8 names, the smallest phones and a tablet beside the phone and the laptop (section 12, Narrow screens). */
const SIZES: readonly Size[] = [{ width: 320, height: 640, phone: true }, { width: 360, height: 740, phone: true }, PHONE, { width: 768, height: 1024, phone: false }, LAPTOP];

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];
const watched: Page[] = [];
const seenViolations: string[] = [];

/** Five Players, one with a display name of 40 characters, the longest a name may be on the design canvas's rows. */
const LONG_NAME = "Fenwick Oakhart of the Silver Lanterns X";
const PLAYER_NAMES = ["Bree", "Corin", "Dana", "Eli", LONG_NAME] as const;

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

/** What a tab shown again hears, on which the campaign's screens read again. The tab stays visible, so each listener reads. */
const SHOWN_AGAIN = `document.dispatchEvent(new Event("visibilitychange"))`;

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

/** The layout checks, after a numbered screenshot: the window alone while a dialog covers the page. */
async function layoutOk(page: Page, size: Size, name: string, opts: { dialog?: boolean } = {}): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m4d-${name}-${size.width}`, { fullPage: !opts.dialog });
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
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages`, { type, title });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

/** A change through the audience route, so its history row is written as a DM's would be. */
async function share(account: TestAccount, campaignId: string, pageId: string, body: unknown): Promise<void> {
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/audience`, body);
  assert.equal(res.status, 200, await res.clone().text());
}

async function stored(pageId: string): Promise<{ audience: string; readers: number }> {
  const { rows } = await db.query<{ audience: string; readers: number }>("select audience, cardinality(readers)::int as readers from pages where id = $1", [pageId]);
  return rows[0]!;
}

async function accountId(account: TestAccount): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
  return rows[0]!.id;
}

/** A title of exactly 80 characters, the longest a title may be, ending in a letter. */
function longTitle(prefix: string): string {
  const title = `${prefix} the Harbormaster of Saltmere and Keeper of the Drowned Bells of the Lantern Road Vellmoor`.slice(0, 80);
  return title.endsWith(" ") ? `${title.slice(0, 79)}s` : title;
}

/** The DM, the five Players and a Viewer, made once and added to each campaign. The DM signs in anew for each, since the file asks for more than one session may in a minute. */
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

async function campaignWithCast(): Promise<{ id: string } & NonNullable<typeof cast>> {
  const c = await castOf();
  const campaign = await newCampaign(server, c.dm, longCampaignName());
  for (const p of c.players) await addMember(campaign.id, p.email, "player");
  await addMember(campaign.id, c.viewer.email, "viewer");
  return { id: campaign.id, ...c, dm: { ...c.dm, cookie: await signInCookie(server, c.dm) } };
}

/**
 * The pages a list reads. Mira, an 80-character title, is shared with
 * Bree, the Docks with the party and the Bells with all five Players. The
 * Old Mill is read by the party with no change in history, as a page whose
 * sharing change was trimmed, and the Ledger was shared with the party,
 * then hidden again.
 */
async function seedPages(w: Awaited<ReturnType<typeof campaignWithCast>>, width: number) {
  const ids = await Promise.all(w.players.map(accountId));
  const mira = await newPage(w.dm, w.id, "person", longTitle(`Mira ${width}`));
  await share(w.dm, w.id, mira.id, { audience: "chosen", readers: [ids[0]!] });
  const docks = await newPage(w.dm, w.id, "place", "The Docks");
  await share(w.dm, w.id, docks.id, { audience: "party" });
  const bells = await newPage(w.dm, w.id, "quest", "The Drowned Bells");
  await share(w.dm, w.id, bells.id, { audience: "chosen", readers: ids });
  const mill = await newPage(w.dm, w.id, "place", "The Old Mill");
  await db.query("update pages set audience = 'party' where id = $1", [mill.id]);
  const ledger = await newPage(w.dm, w.id, "lore", "Ledger");
  await share(w.dm, w.id, ledger.id, { audience: "party" });
  await share(w.dm, w.id, ledger.id, { audience: "dms" });
  return { ids, mira, docks, bells, mill, ledger };
}

/** Who knows what from the index: at the side on a wide screen, in the menu on a phone, directly below Members. */
async function fromIndex(page: Page, size: Size): Promise<void> {
  if (size.phone) await press(size, page.getByRole("button", { name: "Menu" }));
  const index = page.getByRole("navigation", { name: "Campaign" }).last();
  // The index stands before its campaign is read, and its links only after.
  await index.getByRole("link", { name: "Members", exact: true }).waitFor();
  const rows = await index.getByRole("link").allTextContents();
  const members = rows.indexOf("Members");
  assert.ok(members >= 0, "the index lists Members");
  assert.deepEqual(rows.slice(members, members + 4), ["Members", "Who knows what", "Settings", "Trash"]);
  await press(size, index.getByRole("link", { name: "Who knows what", exact: true }));
  await page.getByRole("heading", { level: 1, name: "Who knows what" }).waitFor();
}

/** **Share again** opens the audience picker for the entry, which this answers. */
async function openAgain(page: Page, size: Size, entry: string): Promise<Locator> {
  await press(size, page.getByRole("button", { name: `Share again: ${entry}`, exact: true }));
  // The heading says what kind of thing it is, and the line under it which one, with its page.
  const picker = page.getByRole("dialog", { name: `Who sees this ${!entry.includes(", ") ? "page" : entry.includes(", secret: ") ? "secret" : "value"}`, exact: true });
  await picker.getByText(entry, { exact: true }).waitFor();
  return picker;
}

/** Runs a check until it holds, for up to 5 seconds. */
async function poll(check: () => Promise<void>): Promise<void> {
  for (const until = Date.now() + 5_000; ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > until) throw err;
    }
  }
}

/** The Players the picker has ticked. */
async function ticked(picker: Locator): Promise<string[]> {
  // Read at once, since a Player who left takes their box along between two reads.
  const on = await picker.getByRole("checkbox").evaluateAll((boxes) => (boxes as unknown as Array<{ checked: boolean; labels: Array<{ textContent: string }> }>).filter((b) => b.checked).map((b) => b.labels[0]!.textContent));
  return PLAYER_NAMES.filter((name) => on.includes(name));
}

function region(page: Page, name: "Reads now" | "No longer reads"): Locator {
  return page.getByRole("region", { name, exact: true });
}

/** The lines of a region's entries, each its title, then its line, as Appendix C writes them, the day put as `<day>`. */
async function lines(page: Page, name: "Reads now" | "No longer reads"): Promise<string[]> {
  const items = region(page, name).getByRole("listitem");
  const out: string[] = [];
  for (const item of await items.all()) {
    // The link's second child, after the page's cover or its slot (docs/design/m4b-covers.md, section 5.3): the name and the type, and the line under them.
    const words = item.getByRole("link").locator(":scope > :nth-child(2)");
    const title = (await words.locator(":scope > :first-child > :first-child").textContent()) ?? "";
    const line = (await words.locator(":scope > :nth-child(2)").textContent()) ?? "";
    out.push(`${title} · ${line.replace(/[A-Z][a-z]{2} \d{1,2}(, \d{4})?/, "<day>")}`);
  }
  return out;
}

describe("Who knows what, end to end", () => {
  for (const size of SIZES) {
    test(`a DM opens Who knows what from the index, reads Bree's list and the party's, and shares a page again and undoes it, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const p = await seedPages(w, size.width);
      const { context, page } = await open(size, `/c/${w.id}`, w.dm);
      try {
        await fromIndex(page, size);
        await page.getByText("What each player can read, and what was hidden from them again.", { exact: true }).waitFor();
        const rows = page.locator("main").getByRole("button", { name: / · (Player|every player and Viewer)$/ });
        await rows.first().waitFor();
        assert.deepEqual(await rows.allTextContents(), ["Bree · Player", "Corin · Player", "Dana · Player", "Eli · Player", `${LONG_NAME} · Player`, "The party · every player and Viewer"]);
        await layoutOk(page, size, "who-knows-what-members");

        // Bree: what she reads now, newest first, the Old Mill last, then the Ledger she no longer reads.
        await press(size, page.getByRole("button", { name: "Bree · Player", exact: true }));
        await page.getByRole("heading", { level: 2, name: "Bree" }).waitFor();
        await region(page, "No longer reads").waitFor();
        assert.deepEqual(await lines(page, "Reads now"), [
          "The Drowned Bells · Shared with Bree · <day>",
          "The Docks · Shared with the party · <day>",
          `${p.mira.title} · Shared with Bree · <day>`,
          "The Old Mill · Shared before the history kept",
        ]);
        assert.deepEqual(await lines(page, "No longer reads"), ["Ledger · Hidden from Bree · <day> · may remember"]);
        assert.equal(await region(page, "Reads now").getByRole("button", { name: /^Share again/ }).count(), 0, "nothing she reads offers Share again");
        await layoutOk(page, size, "who-knows-what-bree");

        // Share again shares nothing itself. Its picker has Bree picked, and Cancel leaves the list as it was, with the focus back on the button.
        let picker = await openAgain(page, size, "Ledger");
        assert.deepEqual(await ticked(picker), ["Bree"]);
        await layoutOk(page, size, "who-knows-what-picker", { dialog: true });
        await press(size, picker.getByRole("button", { name: "Cancel" }));
        await picker.waitFor({ state: "hidden" });
        assert.equal(await page.getByRole("button", { name: "Share again: Ledger", exact: true }).evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement), true, "Cancel gives the focus back");
        assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });

        // The picker's own button names her: the Ledger moves to what she reads now, and the line offers Undo, which moves it back.
        picker = await openAgain(page, size, "Ledger");
        await press(size, picker.getByRole("button", { name: "Share with Bree", exact: true }));
        await picker.waitFor({ state: "hidden" });
        assert.equal(await page.getByRole("heading", { level: 2, name: "Bree" }).evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement), true, "the focus is back on her list");
        const notice = page.getByRole("status").filter({ hasText: "Shared with Bree." });
        await notice.getByRole("button", { name: "Undo" }).waitFor();
        await region(page, "Reads now").getByRole("link", { name: /^Ledger/ }).waitFor();
        assert.deepEqual(await stored(p.ledger.id), { audience: "chosen", readers: 1 });
        assert.equal((await lines(page, "Reads now"))[0], "Ledger · Shared with Bree · <day>");
        await layoutOk(page, size, "who-knows-what-shared-again");
        await press(size, notice.getByRole("button", { name: "Undo" }));
        await page.getByRole("status").filter({ hasText: "Ledger is back as it was." }).waitFor();
        await region(page, "No longer reads").getByRole("link", { name: /^Ledger/ }).waitFor();
        assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });

        // The party: what every Player and Viewer reads, and the Ledger hidden from them.
        await press(size, page.getByRole("button", { name: "Back to Who knows what", exact: true }));
        await press(size, page.getByRole("button", { name: "The party · every player and Viewer", exact: true }));
        await page.getByRole("heading", { level: 2, name: "The party" }).waitFor();
        await region(page, "No longer reads").waitFor();
        assert.deepEqual(await lines(page, "Reads now"), ["The Docks · Shared with the party · <day>", "The Old Mill · Shared before the history kept"]);
        assert.deepEqual(await lines(page, "No longer reads"), ["Ledger · Hidden from the party · <day> · may remember"]);
        await layoutOk(page, size, "who-knows-what-party");

        // The 40-character name: no row of theirs is wider than the screen.
        await press(size, page.getByRole("button", { name: "Back to Who knows what", exact: true }));
        await press(size, page.getByRole("button", { name: `${LONG_NAME} · Player`, exact: true }));
        await page.getByRole("heading", { level: 2, name: LONG_NAME }).waitFor();
        await region(page, "No longer reads").waitFor();
        assert.deepEqual(await lines(page, "No longer reads"), [`Ledger · Hidden from ${LONG_NAME} · <day> · may remember`]);
        await layoutOk(page, size, "who-knows-what-long-name");
      } finally {
        await done(context);
      }
    });
  }
});

describe("Share again asks first (D-261223-41)", () => {
  test("a double tap on Share again shares nothing, and neither does a tap where its picker's button came up, until a moment later, on a phone", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 3);
    const map = await newPage(w.dm, w.id, "map", "Bree's Map");
    await share(w.dm, w.id, map.id, { audience: "chosen", readers: [p.ids[0]!] });
    await share(w.dm, w.id, map.id, { audience: "dms" });
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      let sent = 0;
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url().endsWith("/audience")) sent++;
      });
      await press(PHONE, page.getByRole("button", { name: "Bree · Player", exact: true }));
      const again = page.getByRole("button", { name: /^Share again: / }).first();
      await again.scrollIntoViewIfNeeded();
      const middle = async (control: Locator) => {
        const box = (await control.boundingBox())!;
        return [box.x + box.width / 2, box.y + box.height / 2] as const;
      };
      const spot = await middle(again);
      await hurried(page);
      await page.touchscreen.tap(...spot);
      await page.touchscreen.tap(...spot);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(sent, 0);
      const picker = page.getByRole("dialog");
      await picker.waitFor();
      assert.deepEqual(await stored(map.id), { audience: "dms", readers: 0 });
      assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });
      await picker.getByRole("checkbox", { name: "Bree", exact: true }).waitFor();
      await new Promise((r) => setTimeout(r, PRESS_AGAIN_MS));
      await press(PHONE, picker.getByRole("button", { name: "Cancel" }));
      await picker.waitFor({ state: "hidden" });

      // The page's clock stands still, so the moment lasts as long as the test needs.
      await holdClock(page);
      await page.touchscreen.tap(...spot);
      await picker.waitFor();
      // Its history comes with an answer of its own, and moves the button until it stands.
      await picker.getByRole("checkbox", { name: "Bree", exact: true }).waitFor();
      await picker.getByText(/^Now: only you\. Hidden /).waitFor();
      await draws(page);
      const button = await middle(picker.getByRole("button", { name: "Share with Bree", exact: true }));
      await page.touchscreen.tap(...button);
      assert.equal(sent, 0, "the tap came before the button takes one");
      await pastDoubleTap(page);
      await page.touchscreen.tap(...button);
      await page.getByRole("status").filter({ hasText: "Shared with Bree." }).waitFor();
      assert.equal(sent, 1);
    } finally {
      await done(context);
    }
  });

  test("no choice among ten Players moves a row or a button of its picker, though the widest names have the fewest letters", async () => {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const { id } = await newCampaign(server, dm, longCampaignName());
    const wide = ["MWMW", "WMWM"];
    for (const displayName of [...[..."bcdefghk"].map((letter) => `${"i".repeat(11)}${letter}`), ...wide]) await addMember(id, (await signedUpAccount(server, { displayName })).email, "player");
    const ledger = await newPage(dm, id, "lore", "Ledger");
    await share(dm, id, ledger.id, { audience: "party" });
    await share(dm, id, ledger.id, { audience: "dms" });
    const { context, page } = await open(LAPTOP, `/c/${id}/who-knows-what`, dm);
    try {
      await press(LAPTOP, page.getByRole("button", { name: "The party · every player and Viewer", exact: true }));
      const picker = await openAgain(page, LAPTOP, "Ledger");
      const boxes = async () => {
        // The list may scroll, so each place is read from its top.
        await picker.evaluate((el: { scrollTop: number }) => (el.scrollTop = 0));
        const at: string[] = [];
        for (const control of await picker.locator("input, button").all()) at.push(Object.values((await control.boundingBox())!).map((n) => n.toFixed(2)).join(" "));
        return at;
      };
      const before = await boxes();
      for (const name of wide) {
        await press(LAPTOP, picker.getByRole("checkbox", { name, exact: true }));
        assert.deepEqual(await boxes(), before, `after ${name}`);
      }
      await picker.getByRole("button", { name: "Share with 2 players", exact: true }).waitFor();
    } finally {
      await done(context);
    }
  });

  test("its picker opens with the member picked beside those who read the entry now, for a page, a secret and a value, and with the party on the party's list", async () => {
    const w = await campaignWithCast();
    const [bree, corin] = await Promise.all(w.players.map(accountId));
    const ledger = await newPage(w.dm, w.id, "lore", "Ledger");
    await share(w.dm, w.id, ledger.id, { audience: "chosen", readers: [bree, corin] });
    await share(w.dm, w.id, ledger.id, { audience: "chosen", readers: [corin] });
    // Mira, whose secret and Status Bree read, then all three hidden again.
    const mira = await newPage(w.dm, w.id, "person", "Mira Vell");
    const secret = randomUUID();
    const doc = { type: "doc", content: [{ type: "secret", attrs: { id: secret }, content: [{ type: "paragraph", content: [{ type: "text", text: "The ledgers are forged." }] }] }] };
    const saved = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/body`, { baseRev: 0, saveId: randomUUID(), doc });
    assert.equal(saved.status, 200, await saved.clone().text());
    const valued = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/properties`, { trueValues: { status: "dead" } });
    assert.equal(valued.status, 200, await valued.clone().text());
    await share(w.dm, w.id, mira.id, { audience: "party" });
    for (const item of [{ kind: "secret", id: secret }, { kind: "field", key: "status" }]) {
      await share(w.dm, w.id, mira.id, { audience: "chosen", readers: [bree], item });
      await share(w.dm, w.id, mira.id, { audience: "dms", item });
    }
    await share(w.dm, w.id, mira.id, { audience: "dms" });
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Bree · Player", exact: true }));
      for (const [entry, picked] of [
        ["Ledger", ["Bree", "Corin"]],
        ["Mira Vell", ["Bree"]],
        ["Mira Vell, secret: The ledgers are forged.", ["Bree"]],
        ["Mira Vell, status", ["Bree"]],
      ] as const) {
        const picker = await openAgain(page, PHONE, entry);
        assert.equal(await picker.getByRole("radio", { name: "Chosen players" }).isChecked(), true, entry);
        assert.deepEqual(await ticked(picker), picked, entry);
        await picker.getByRole("button", { name: "Share with Bree", exact: true }).waitFor();
        // The picker's own words stay: an item waits for its page, which Bree can't read.
        await picker.getByText(/^Bree sees it the next time Bree opens a page/).waitFor();
        assert.equal(await picker.getByText("Bree can't read this page yet, so Bree sees this once you share the page.", { exact: true }).count(), entry.includes(",") ? 1 : 0, entry);
        await layoutOk(page, PHONE, `who-knows-what-picker-${entry.replaceAll(/[^A-Za-z]+/g, "-").toLowerCase()}`, { dialog: true });
        await press(PHONE, picker.getByRole("button", { name: "Cancel" }));
        await picker.waitFor({ state: "hidden" });
      }
      // The secret is shared, and nothing else of the page.
      const picker = await openAgain(page, PHONE, "Mira Vell, secret: The ledgers are forged.");
      await press(PHONE, picker.getByRole("button", { name: "Share with Bree", exact: true }));
      await page.getByRole("status").filter({ hasText: "Shared with Bree." }).waitFor();
      const { rows } = await db.query<{ audience: string; readers: string[] }>("select audience, readers from page_secrets where id = $1", [secret]);
      assert.deepEqual(rows, [{ audience: "chosen", readers: [bree] }]);
      assert.deepEqual(await stored(mira.id), { audience: "dms", readers: 0 });

      await press(PHONE, page.getByRole("button", { name: "Back to Who knows what", exact: true }));
      await press(PHONE, page.getByRole("button", { name: "The party · every player and Viewer", exact: true }));
      const party = await openAgain(page, PHONE, "Mira Vell");
      assert.equal(await party.getByRole("radio", { name: /^The party/ }).isChecked(), true);
      assert.deepEqual(await ticked(party), []);
      await press(PHONE, party.getByRole("button", { name: "Share with the party", exact: true }));
      await page.getByRole("status").filter({ hasText: "Shared with the party." }).waitFor();
      assert.deepEqual(await stored(mira.id), { audience: "party", readers: 0 });
    } finally {
      await done(context);
    }
  });
});

describe("Who knows what, refused and gated", () => {
  test("its picker says how a secret is shared until its page is read, and then who reads it now", async () => {
    const w = await campaignWithCast();
    const [bree, corin] = await Promise.all(w.players.map(accountId));
    const mira = await newPage(w.dm, w.id, "person", "Mira Vell");
    const secret = randomUUID();
    const doc = { type: "doc", content: [{ type: "secret", attrs: { id: secret }, content: [{ type: "paragraph", content: [{ type: "text", text: "The ledgers are forged." }] }] }] };
    const saved = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/body`, { baseRev: 0, saveId: randomUUID(), doc });
    assert.equal(saved.status, 200, await saved.clone().text());
    // Hidden from Bree, and still Corin's, who can't read its page.
    await share(w.dm, w.id, mira.id, { audience: "party" });
    for (const readers of [[bree, corin], [corin]]) await share(w.dm, w.id, mira.id, { audience: "chosen", readers, item: { kind: "secret", id: secret } });
    await share(w.dm, w.id, mira.id, { audience: "dms" });
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Bree · Player", exact: true }));
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route(`**/api/campaigns/${w.id}/pages/${mira.id}`, async (route) => {
        await held;
        await route.continue();
      });
      const picker = await openAgain(page, PHONE, "Mira Vell, secret: The ledgers are forged.");
      await picker.getByText("Shared with Corin", { exact: true }).waitFor();
      assert.equal(await picker.getByText(/^Now:/).count(), 0);
      answer();
      await picker.getByText("Now: only you. Corin can't read this page yet, so Corin sees this once you share the page.", { exact: true }).waitFor();
      // Shared meanwhile from another screen, the page is read again with the list.
      await share(w.dm, w.id, mira.id, { audience: "party" });
      await page.evaluate(() => {
        const { document, Event } = globalThis as unknown as { document: { dispatchEvent(e: object): void }; Event: new (type: string) => object };
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await picker.getByText(/^Now: Corin and you\. Hidden .+ · Bree may remember$/).waitFor();
    } finally {
      await done(context);
    }
  });

  test("another DM moves a page to the trash while Share again's picker is open: the picker closes, and the page's row says it is in the trash", async () => {
    const w = await campaignWithCast();
    const [bree, corin] = await Promise.all(w.players.map(accountId));
    const ledger = await newPage(w.dm, w.id, "lore", "Ledger");
    // Hidden from Bree, and still Corin's.
    for (const readers of [[bree, corin], [corin]]) await share(w.dm, w.id, ledger.id, { audience: "chosen", readers });
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Bree · Player", exact: true }));
      const picker = await openAgain(page, PHONE, "Ledger");
      await picker.getByText(/^Now: Corin and you/).waitFor();
      const trashed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/pages/${ledger.id}`);
      assert.equal(trashed.status, 204, await trashed.clone().text());
      await page.evaluate(SHOWN_AGAIN);
      await picker.waitFor({ state: "hidden" });
      await region(page, "No longer reads").getByText(/ · In the trash · may remember$/).waitFor();
      assert.equal(await page.getByRole("button", { name: /^Share again/ }).count(), 0);
      assert.equal(await page.getByRole("heading", { level: 2, name: "Bree" }).evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement), true, "the focus is back on her list");
    } finally {
      await done(context);
    }
  });

  test("a Player who left before their Share again's picker opens is offered no share, and their list closes to the members read again", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 4);
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Corin · Player", exact: true }));
      const again = page.getByRole("button", { name: "Share again: Ledger", exact: true });
      await again.waitFor();
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[1]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, again);
      await page.getByText("Corin isn't a player here any more.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Bree · Player", exact: true }).waitFor();
      // The list leaves once the members are read again, which may be after the line above shows.
      await page.getByRole("button", { name: "Corin · Player", exact: true }).waitFor({ state: "hidden" });
      assert.equal(await page.getByRole("dialog").count(), 0);
    } finally {
      await done(context);
    }
  });

  test("a Player who left meets the audience route's refusal at Share again, and their list closes to the members read again", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 1);
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Corin · Player", exact: true }));
      const picker = await openAgain(page, PHONE, "Ledger");
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[1]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, picker.getByRole("button", { name: "Share with Corin", exact: true }));
      // Refused as no Player now, the list closes, as a refused read of it does, and the members are read again without Corin.
      await page.getByText("Corin isn't a player here any more.", { exact: true }).waitFor();
      assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });
      await page.getByRole("button", { name: "Bree · Player", exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Corin · Player", exact: true }).count(), 0);
      await layoutOk(page, PHONE, "who-knows-what-left");
    } finally {
      await done(context);
    }
  });

  test("a refusal that lands after the DM moved on to another member's list leaves that list, its words and its line with Undo as they were", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 2);
    // A page only Corin no longer reads, so his Share again changes another page than Bree's.
    const map = await newPage(w.dm, w.id, "map", "Corin's Map");
    await share(w.dm, w.id, map.id, { audience: "chosen", readers: [p.ids[1]!] });
    await share(w.dm, w.id, map.id, { audience: "dms" });
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      // Bree's Share again of the Ledger is held in the network until the test lets it go.
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      await page.route((url) => url.pathname.endsWith(`/pages/${p.ledger.id}/audience`), async (route) => {
        await released;
        await route.continue();
      });
      await page.getByRole("button", { name: "Bree · Player", exact: true }).click();
      const held = await openAgain(page, LAPTOP, "Ledger");
      await held.getByRole("button", { name: "Share with Bree", exact: true }).click();
      await held.getByRole("button", { name: "Cancel" }).click();
      // Bree leaves, so the held share will be refused naming her.
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[0]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await page.getByRole("button", { name: "Back to Who knows what", exact: true }).click();
      await page.getByRole("button", { name: "Corin · Player", exact: true }).click();
      await page.getByRole("heading", { level: 2, name: "Corin" }).waitFor();
      await (await openAgain(page, LAPTOP, "Corin's Map")).getByRole("button", { name: "Share with Corin", exact: true }).click();
      const line = page.getByRole("status").filter({ hasText: "Shared with Corin." });
      await line.getByRole("button", { name: "Undo" }).waitFor();
      const refused = page.waitForResponse((res) => res.url().endsWith(`/pages/${p.ledger.id}/audience`));
      release();
      assert.equal((await refused).status(), 409);
      // Long enough for the refusal's handlers to run, which a wrong one does at once.
      await page.waitForTimeout(500);
      assert.equal(await page.getByRole("heading", { level: 2, name: "Corin" }).count(), 1, "Corin's list stays open");
      assert.equal(await page.getByText("Bree isn't a player here any more.").count(), 0, "no words of Bree's refusal");
      // Corin's controller still stands: its Undo sends and lands.
      await line.getByRole("button", { name: "Undo" }).click();
      await page.getByRole("status").filter({ hasText: "Corin's Map is back as it was." }).waitFor();
      assert.deepEqual(await stored(map.id), { audience: "dms", readers: 0 });
      assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });
    } finally {
      await done(context);
    }
  });

  /**
   * A page Bree no longer reads, shared with `before`. The list is read
   * and **Share again**'s picker opened, then the page changes as `change`
   * does, and the share is refused as built on a stale read (D-261207-7).
   * The picker says so and goes on from the page as it is now, with the
   * Players of `now` ticked, so the next share reaches them and no others
   * (D-261223-41).
   */
  async function staleShare(title: string, before: readonly string[], change: (w: Awaited<ReturnType<typeof campaignWithCast>>, idOf: (name: string) => string, pageId: string) => Promise<void>, now: readonly string[]) {
    const w = await campaignWithCast();
    const ids = await Promise.all(w.players.map(accountId));
    const idOf = (name: string) => ids[PLAYER_NAMES.findIndex((n) => n === name)]!;
    const made = await newPage(w.dm, w.id, "lore", title);
    await share(w.dm, w.id, made.id, { audience: "chosen", readers: ["Bree", ...before].map(idOf) });
    await share(w.dm, w.id, made.id, { audience: "chosen", readers: before.map(idOf) });
    const readers = async () => (await db.query<{ readers: string[] }>("select readers from pages where id = $1", [made.id])).rows[0]!.readers.sort();
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await page.getByRole("button", { name: "Bree · Player", exact: true }).click();
      const picker = await openAgain(page, LAPTOP, title);
      assert.deepEqual(await ticked(picker), ["Bree", ...before]);
      await change(w, idOf, made.id);
      const changed = await readers();
      await picker.getByRole("button", { name: "Share with Bree", exact: true }).click();
      await picker.getByText(`Who sees ${title} changed since this list was read. Check it, then share it again.`, { exact: true }).waitFor();
      // The refused share wrote nothing.
      assert.deepEqual(await readers(), changed);
      await poll(async () => assert.deepEqual(await ticked(picker), now));
      await picker.getByRole("button", { name: "Share with Bree", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Shared with Bree." }).getByRole("button", { name: "Undo" }).waitFor();
      await region(page, "Reads now").getByRole("link", { name: new RegExp(`^${title}`) }).waitFor();
      assert.deepEqual(await readers(), now.map(idOf).sort());
    } finally {
      await done(context);
    }
  }

  test("another DM hides a page from Corin while Share again's picker is open: the share for Bree is refused, the list reads again, and the next leaves Corin out", async () => {
    await staleShare("Hidden Ledger", ["Corin"], async (w, _idOf, pageId) => share(w.dm, w.id, pageId, { audience: "dms" }), ["Bree"]);
  });

  test("Corin leaves while Share again's picker is open: the share for Bree is refused, and the next keeps Dana and leaves Corin out", async () => {
    await staleShare(
      "Left Ledger",
      ["Corin", "Dana"],
      async (w, idOf) => {
        const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${idOf("Corin")}`);
        assert.equal(removed.status, 204, await removed.clone().text());
      },
      ["Bree", "Dana"],
    );
  });

  test("another DM shares a page with Dana while Share again's picker is open: the share for Bree is refused, and the next keeps Dana", async () => {
    await staleShare("Shared Ledger", ["Corin"], async (w, idOf, pageId) => share(w.dm, w.id, pageId, { audience: "chosen", readers: ["Corin", "Dana"].map(idOf) }), ["Bree", "Corin", "Dana"]);
  });

  test("Show more reads the next 100, and after the page its cursor names is deleted for good, reads the list again from the start", async () => {
    const w = await campaignWithCast();
    const dmId = await accountId(w.dm);
    // 205 pages the party reads, made as the owner, none in history, so they sort by page ID.
    await db.query(
      `insert into pages (campaign_id, id, type, title, title_keys, body, created_by, text_bytes, audience)
       select $1, gen_random_uuid(), 'lore', 'Lore ' || lpad(g::text, 3, '0'), array['lore', lpad(g::text, 3, '0')], '{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb, $2, 0, 'party'
         from generate_series(1, 205) g`,
      [w.id, dmId],
    );
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Bree · Player", exact: true }));
      const entries = region(page, "Reads now").getByRole("listitem");
      const more = page.getByRole("button", { name: "Show more", exact: true });
      await more.waitFor();
      assert.equal(await entries.count(), 100);
      await more.tap({ trial: true });
      const { x, y, width, height } = (await more.boundingBox())!;
      const spot = [x + width / 2, y + height / 2] as const;
      const at = page.url();
      await holdClock(page);
      await page.touchscreen.tap(...spot);
      await entries.nth(199).waitFor();
      // A second tap there lands on an entry it brought.
      await page.touchscreen.tap(...spot);
      await page.waitForTimeout(300);
      assert.equal(page.url(), at);
      await pastDoubleTap(page);
      await page.clock.resume();
      assert.equal(await entries.count(), 200);
      // The page the next request's cursor names goes for good.
      const href = (await entries.nth(199).getByRole("link").getAttribute("href")) ?? "";
      const cursor = href.split("/").at(-1)!;
      assert.equal((await db.query("delete from pages where id = $1", [cursor])).rowCount, 1);
      await press(PHONE, more);
      // The list starts again from the top: the first 100, with Show more to go on.
      await entries.nth(100).waitFor({ state: "detached" });
      assert.equal(await entries.count(), 100);
      await more.waitFor();
      assert.equal(await page.locator(`a[href$="${cursor}"]`).count(), 0);
      await layoutOk(page, PHONE, "who-knows-what-more");
    } finally {
      await done(context);
    }
  });

  test("a Player and a Viewer never see Who knows what, in the index or at its path", async () => {
    const w = await campaignWithCast();
    for (const who of [w.players[0]!, w.viewer]) {
      const { context, page } = await open(LAPTOP, `/c/${w.id}/members`, who);
      try {
        const index = page.getByRole("navigation", { name: "Campaign" });
        await index.getByRole("link", { name: "Members", exact: true }).waitFor();
        assert.equal(await index.getByRole("link", { name: "Who knows what" }).count(), 0, `${who.displayName}'s index`);
        await page.goto(`${server.origin}/c/${w.id}/who-knows-what`);
        await page.locator("main").first().waitFor();
        await index.getByRole("link", { name: "Members", exact: true }).waitFor();
        assert.equal(await page.getByRole("heading", { name: "Who knows what" }).count(), 0, `${who.displayName} reads their Home there`);
        assert.equal(await page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Who knows what").count(), 0);
      } finally {
        await done(context);
      }
    }
  });

  test("a page's line with Undo goes when the campaign is archived, and stays gone when it reopens (OPUS-5)", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await page.getByRole("button", { name: "Who sees this page: Only you", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "Who sees this page" });
      await picker.getByRole("radio", { name: /^The party/ }).click();
      await picker.getByRole("button", { name: "Share with the party", exact: true }).click();
      await picker.waitFor({ state: "hidden" });
      const line = page.getByRole("status").filter({ hasText: "Shared with the party." });
      await line.getByRole("button", { name: "Undo" }).waitFor();
      // Another DM archives the campaign, and the tab reads it again when it is shown again.
      await db.query("update campaigns set archived_at = now() where id = $1", [w.id]);
      await page.evaluate(SHOWN_AGAIN);
      await page.getByText("This campaign is archived, so it's read only for everyone.").first().waitFor();
      await line.waitFor({ state: "detached" });
      // And reopens it.
      await db.query("update campaigns set archived_at = null where id = $1", [w.id]);
      await page.evaluate(SHOWN_AGAIN);
      await page.getByRole("button", { name: "Who sees this page: The party sees this page", exact: true }).waitFor();
      assert.equal(await page.getByRole("status").filter({ hasText: "Shared with the party." }).count(), 0, "the line set before the archive is gone");
      // The editor's bar keeps its own Undo, so only a line's is counted.
      assert.equal(await page.getByRole("status").getByRole("button", { name: "Undo" }).count(), 0);
      assert.deepEqual(await stored(made.id), { audience: "party", readers: 0 });
    } finally {
      await done(context);
    }
  });
});

describe("Who knows what's protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning but the refused share's", () => {
    assert.ok(watched.length >= 5, "the suite watched its pages");
    assert.deepEqual(seenViolations, []);
    // Chrome logs every answer of 400 or more as a failed resource: the 409s of a share built on a stale read or naming a
    // Player who left, and the 400 of a cursor whose page went for good.
    const refusedShare = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/audience\)$/;
    const staleCursor = /^Failed to load resource: the server responded with a status of 400 \(Bad Request\) \(\S+\/who-knows-what\?member=\S+&after=\S+\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !refusedShare.test(e) && !staleCursor.test(e)), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
