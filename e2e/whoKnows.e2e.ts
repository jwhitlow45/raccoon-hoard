import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import sharp from "sharp";
import { PRESS_AGAIN_MS } from "../client/lib/pressAgain.ts";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { asShown } from "../server/fixtures/asShown.ts";
import { clearLoopbackLimits, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, draws, E2E_PORT, holdClock, hurried, launchChrome, openLine, pastDoubleTap, SHOT_DIR, Shots, sleep, spotOf, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * **Who knows what** in the browser (docs/design/m4-audiences.md, sections
 * 5.5 and 8, Appendix C, and section 12's Flows end to end and Narrow
 * screens for commit 4). A DM opens it from the index, below Members, and
 * finds one line for the party, open, and one for each Player, which says
 * how much they know beyond it. Bree's opens what she reads now, an
 * 80-character title among them and a page shared with five chosen Players,
 * one with a 40-character display name, and what was hidden from her
 * again, with **Share again**. **Share again** opens the audience picker
 * with her picked, whose **Share with Bree** leaves the row in its place
 * with **Undo** until the page is opened again. The party's says what every
 * Player and Viewer reads, its newest first and a page shared before the
 * history kept. Each state is checked at 320, 360 and 390 px, by taps, and
 * at 768 and 1,280 px, for sideways overflow, cut breadcrumbs and, on the
 * phone, targets under 44 px. Then, at one width each, a double tap on
 * **Share again** shares nothing (D-261223-41), its picker opens with the
 * right choice for a page, a secret and a value, on a Player's list and the
 * party's, and closes once the entry's page is in the trash, a Player who
 * left meets the audience route's refusal and loses their line, with
 * another row's **Undo** left as it was, **Share again** built on a list
 * another DM or a departure has made stale is refused and builds on the list
 * read again (D-261207-7), the party's list opens from its newest to the
 * rest, **Show more** goes on and starts again from the top once its
 * cursor's page is deleted, a Player and a Viewer never see the index's row
 * nor the screen at its path, and a page's **Undo** goes with an archive and
 * stays gone when the campaign reopens (commit 3's review, OPUS-5). axe-core is not a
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
async function share(account: TestAccount, campaignId: string, pageId: string, body: object): Promise<void> {
  const { page } = (await (await api(account, "GET", `/api/campaigns/${campaignId}/pages/${pageId}`)).json()) as { page: PageAnswer };
  const res = await api(account, "POST", `/api/campaigns/${campaignId}/pages/${pageId}/audience`, asShown(page, body));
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

/** The DM, the five Players and a Viewer, made once and added to each campaign, and anew once the DM has nearly all the campaigns an account may. The DM signs in anew for each, since the file asks for more than one session may in a minute. */
let cast: { dm: TestAccount; players: TestAccount[]; viewer: TestAccount } | null = null;
let campaigns = 0;

async function castOf(): Promise<NonNullable<typeof cast>> {
  if (campaigns++ % 15 !== 0 && cast !== null) return cast;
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

/** The line of the party or of a Player, and the list it opens. */
const lineOf = (page: Page, name: string) => page.locator("main").getByRole("region", { name, exact: true });

/** **Share again** opens the audience picker for the entry of that list, which this answers. */
async function openAgain(page: Page, size: Size, list: Locator, entry: string): Promise<Locator> {
  await press(size, list.getByRole("button", { name: `Share again: ${entry}`, exact: true }));
  // The heading says what kind of thing it is, and the lines under it which one, as the page's own picker does, and its page.
  const [title, item] = entry.split(", ") as [string, string?];
  const secret = item?.startsWith("secret: ") === true;
  const picker = page.getByRole("dialog", { name: `Who sees this ${item === undefined ? "page" : secret ? "secret" : "value"}`, exact: true });
  await picker.getByText(title, { exact: true }).waitFor();
  if (item !== undefined) await picker.getByText(secret ? item.slice("secret: ".length) : `${item.charAt(0).toUpperCase()}${item.slice(1)}`, { exact: true }).waitFor();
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

type Words = { innerText: string };

/** Each line as it is read from left to right: whose it is, what is said under the name, and how much its list holds. */
async function linesOf(page: Page): Promise<string[]> {
  return page.locator("main").getByRole("heading", { level: 2 }).getByRole("button").evaluateAll((all) => (all as unknown as Words[]).map((line) => line.innerText.split("\n").filter((w) => w !== "").join(" | ")));
}

/** The entries under one heading of a list, each its title, then its words, the day put as `<day>`. */
async function entriesOf(list: Locator, name: "Reads now" | "Hidden again"): Promise<string[]> {
  const all = await list.getByRole("list", { name, exact: true }).getByRole("link").evaluateAll((links) =>
    (links as unknown as Array<{ getAttribute(name: string): string; ownerDocument: { getElementById(id: string): Words & { firstElementChild: Words } } }>).map((link) => [
      link.ownerDocument.getElementById(link.getAttribute("aria-labelledby")).firstElementChild.innerText,
      link.ownerDocument.getElementById(link.getAttribute("aria-describedby")).innerText,
    ]),
  );
  return all.map(([title, words]) => `${title} · ${words!.trim().replaceAll("\u00a0", " ").replaceAll(/\n+/g, ", ").replace(/[A-Z][a-z]{2} \d{1,2}(, \d{4})?/, "<day>")}`);
}

const hasFocus = (at: Locator) => at.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement);

/** Where every line, entry and button of the page stands. */
async function places(page: Page): Promise<string[]> {
  return page.locator("main").locator("h2 button, li a, li button").evaluateAll((all) => (all as unknown as Array<{ getBoundingClientRect(): { x: number; y: number; height: number } }>).map((el) => el.getBoundingClientRect()).map((b) => `${b.x.toFixed(1)} ${b.y.toFixed(1)} ${b.height.toFixed(1)}`));
}

describe("Who knows what, end to end", () => {
  for (const size of SIZES) {
    test(`a DM opens Who knows what from the index, reads the party's list and Bree's, and shares a page again and undoes it, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const p = await seedPages(w, size.width);
      const { context, page } = await open(size, `/c/${w.id}`, w.dm);
      try {
        await fromIndex(page, size);
        await page.getByText("What each player can read, and what was hidden from them again.", { exact: true }).waitFor();
        // One line each, the party's first and open. Each says how much is in it, and a Player's what they know beyond the party.
        const others = ["Corin", "Dana", "Eli", LONG_NAME].map((name) => `${name} | 1 of their own, 1 hidden again`);
        const theirs = (bree: string) => [`The party${size.width < 640 ? "" : " | Every player and Viewer reads this"} | 2 shared, 1 hidden again`, `Bree | ${bree}`, ...others];
        await poll(async () => assert.deepEqual(await linesOf(page), theirs("2 of their own, 1 hidden again")));
        const party = lineOf(page, "The party");
        assert.deepEqual(await entriesOf(party, "Reads now"), ["The Docks · Shared <day>", "The Old Mill · Shared before the history kept"]);
        assert.deepEqual(await entriesOf(party, "Hidden again"), ["Ledger · Hidden <day> · may remember"]);
        assert.equal(await page.getByRole("button", { name: /^Share again/ }).count(), 1, "nothing the party reads offers it, and the Players' lines are shut");
        await layoutOk(page, size, "who-knows-what-party");

        // Bree: what only she and some others read, newest first, then the Ledger that was hidden from her with the party.
        const bree = lineOf(page, "Bree");
        await openLine(bree);
        assert.deepEqual(await entriesOf(bree, "Reads now"), ["The Drowned Bells · Shared with 5 players · <day>", `${p.mira.title} · Shared <day>`]);
        assert.deepEqual(await entriesOf(bree, "Hidden again"), ["Ledger · Hidden <day> · may remember"]);
        await layoutOk(page, size, "who-knows-what-bree");

        // Share again shares nothing itself. Its picker has Bree picked, and Cancel leaves the list as it was, with the focus back on the button.
        const again = bree.getByRole("button", { name: "Share again: Ledger", exact: true });
        assert.equal((await again.innerText()).trim(), "Share again…");
        assert.equal(await again.locator("[data-arrow]").count(), 0, "a verb that asks for something first has dots, and an arrow opens the choice of a state (MEMBERS-FIRST-FABLE-3)");
        let picker = await openAgain(page, size, bree, "Ledger");
        assert.deepEqual(await ticked(picker), ["Bree"]);
        await layoutOk(page, size, "who-knows-what-picker", { dialog: true });
        await press(size, picker.getByRole("button", { name: "Cancel" }));
        await picker.waitFor({ state: "hidden" });
        assert.equal(await hasFocus(again), true, "Cancel gives the focus back");
        assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });

        // The picker's own button names her. The Ledger keeps its place and says what happened, and Undo stands where Share again did.
        await draws(page);
        const before = await places(page);
        picker = await openAgain(page, size, bree, "Ledger");
        await press(size, picker.getByRole("button", { name: "Share with Bree", exact: true }));
        await picker.waitFor({ state: "hidden" });
        const undo = bree.getByRole("button", { name: "Undo: Shared with Bree. Ledger", exact: true });
        await undo.waitFor();
        assert.equal(await hasFocus(undo), true, "the focus is where it was");
        assert.deepEqual(await entriesOf(bree, "Hidden again"), ["Ledger · Shared just now"]);
        assert.deepEqual(await stored(p.ledger.id), { audience: "chosen", readers: 1 });
        await draws(page);
        assert.deepEqual(await places(page), before, "nothing moves");
        assert.deepEqual(await linesOf(page), theirs("2 of their own, 1 hidden again"), "the line counts the rows as they stand under it");
        await layoutOk(page, size, "who-knows-what-shared-again");
        await press(size, undo);
        await page.getByRole("status").filter({ hasText: "Ledger is back as it was." }).waitFor();
        await again.waitFor();
        assert.equal(await hasFocus(again), true);
        assert.deepEqual(await entriesOf(bree, "Hidden again"), ["Ledger · Hidden <day> · may remember"]);
        assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });
        await poll(async () => assert.deepEqual(await linesOf(page), theirs("2 of their own, 1 hidden again")));
        assert.deepEqual(await places(page), before);

        // Shared once more, it stands with what she reads now when the page is opened again.
        picker = await openAgain(page, size, bree, "Ledger");
        await press(size, picker.getByRole("button", { name: "Share with Bree", exact: true }));
        await undo.waitFor();
        // The browser still goes back from the sheet's step for a moment, and a page loaded meanwhile would lose to that.
        await waitFor("the sheet's step gone", () => page.evaluate(() => (globalThis as unknown as { history: { state: { sheet?: true } | null } }).history.state?.sheet !== true));
        await page.reload();
        await openLine(bree);
        await bree.getByRole("link", { name: /^Ledger/ }).waitFor();
        assert.equal((await entriesOf(bree, "Reads now"))[0], "Ledger · Shared <day>");
        assert.equal(await bree.getByRole("heading", { name: "Hidden again", exact: true }).count(), 0);

        // The 40-character name: no row of theirs is wider than the screen.
        const long = lineOf(page, LONG_NAME);
        await openLine(long);
        await long.getByRole("link", { name: /^Ledger/ }).waitFor();
        assert.deepEqual(await entriesOf(long, "Hidden again"), ["Ledger · Hidden <day> · may remember"]);
        await layoutOk(page, size, "who-knows-what-long-name");
      } finally {
        await done(context);
      }
    });
  }

  test("what is shared from one open list comes into another with its count, and not before, and leaves the row with Undo where it stands (MFL-SOL-02)", async () => {
    const w = await campaignWithCast();
    const [bree] = await Promise.all(w.players.map(accountId));
    const bells = await newPage(w.dm, w.id, "quest", "The Drowned Bells");
    await share(w.dm, w.id, bells.id, { audience: "chosen", readers: [bree!] });
    await share(w.dm, w.id, bells.id, { audience: "dms" });
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      const [party, hers] = [lineOf(page, "The party"), lineOf(page, "Bree")];
      const lines = async () => (await linesOf(page)).slice(0, 2);
      const [everybody, nobody] = ["The party | Every player and Viewer reads this | ", "Nothing is shared with the party yet."];
      await poll(async () => assert.deepEqual(await lines(), [`${everybody}nothing yet`, "Bree | nothing of their own, 1 hidden again"]));
      await openLine(hers);
      // The party's list answers slowly, once it is asked for.
      let answer = () => {};
      const held = new Promise<void>((go) => (answer = go));
      await page.route(/who-knows-what\?member=party/, async (route) => {
        await held;
        await route.continue();
      });
      const picker = await openAgain(page, LAPTOP, hers, "The Drowned Bells");
      await picker.getByRole("radio", { name: /^The party/ }).check();
      await press(LAPTOP, picker.getByRole("button", { name: "Share with the party", exact: true }));
      const undo = hers.getByRole("button", { name: /^Undo: / });
      await undo.waitFor();
      await sleep(300);
      assert.deepEqual(await lines(), [`${everybody}nothing yet`, "Bree | nothing of their own, 1 hidden again"]);
      assert.equal(await party.getByText(nobody, { exact: true }).count(), 1);
      answer();
      await party.getByRole("link", { name: /^The Drowned Bells/ }).waitFor();
      assert.equal(await party.getByText(nobody, { exact: true }).count(), 0);
      assert.equal((await lines())[0], `${everybody}1 shared`);
      assert.equal(await hasFocus(undo), true);
      // Bree's line shut and opened again keeps the row and its Undo.
      const line = hers.getByRole("heading", { level: 2 }).getByRole("button");
      for (const state of ["hidden", "visible"] as const) {
        await press(LAPTOP, line);
        await undo.waitFor({ state });
      }
      assert.equal((await lines())[1], "Bree | nothing of their own, 1 hidden again");
    } finally {
      await done(context);
    }
  });

  test("the rows of every open list start on one edge, as one of them has a cover and as none has (MEMBERS-FIRST-FABLE-9)", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 1280);
    const picture = await sharp({ create: { width: 60, height: 60, channels: 3, background: "#806040" } }).png().toBuffer();
    const sent = await fetch(`${server.origin}/api/campaigns/${w.id}/pages/${p.mira.id}/images`, { method: "POST", headers: { "content-type": "image/png", origin: server.origin, cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(w.dm) }, body: new Uint8Array(picture) });
    assert.equal(sent.status, 200, await sent.clone().text());
    const { image } = (await sent.json()) as { image: { id: string } };
    const set = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${p.mira.id}/cover`, { cover: { image: image.id, x: 0.5, y: 0.5, description: "" } });
    assert.equal(set.status, 200, await set.clone().text());
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    /** Where the names and the buttons of the rows start, each once. */
    const edges = () => page.locator("main").locator("li a > span:nth-child(2), li [data-kind]:not(a)").evaluateAll((all) => [...new Set((all as unknown as Array<{ getBoundingClientRect(): { x: number } }>).map((el) => Math.round(el.getBoundingClientRect().x)))]);
    try {
      await lineOf(page, "The party").getByRole("link", { name: /^The Docks/ }).waitFor();
      const without = await edges();
      assert.equal(without.length, 1, `without a cover in view: ${without.join()}`);
      await openLine(lineOf(page, "Bree"));
      await lineOf(page, "Bree").locator("img[data-cover]").first().waitFor();
      const withOne = await edges();
      assert.equal(withOne.length, 1, `with Mira's: ${withOne.join()}`);
      assert.ok(withOne[0]! > without[0]!, "with room for a cover");
    } finally {
      await done(context);
    }
  });

  test("the party's list opens with its newest four, and what opens the rest says how much is left and takes the focus to the first of it", async () => {
    const w = await campaignWithCast();
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      const { id } = await newPage(w.dm, w.id, "lore", `Page ${n}`);
      await share(w.dm, w.id, id, { audience: "party" });
      if (n < 3) await share(w.dm, w.id, id, { audience: "dms" });
    }
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      const party = lineOf(page, "The party");
      // One left alone would be shown, not counted.
      await party.getByRole("link", { name: /^Page 3/ }).waitFor();
      assert.equal(await party.getByRole("listitem").count(), 7);
      const { id } = await newPage(w.dm, w.id, "lore", "Page 8");
      await share(w.dm, w.id, id, { audience: "party" });
      await page.reload();
      const rest = party.getByRole("button", { name: "Show 2 more and 2 hidden again", exact: true });
      await rest.waitFor();
      assert.deepEqual((await entriesOf(party, "Reads now")).map((words) => words.slice(0, 6)), ["Page 8", "Page 7", "Page 6", "Page 5"]);
      assert.equal(await party.getByRole("heading", { name: "Hidden again", exact: true }).count(), 0);
      await rest.focus();
      await page.keyboard.press("Enter");
      await rest.waitFor({ state: "detached" });
      assert.equal(await party.getByRole("listitem").count(), 8);
      assert.equal(await hasFocus(party.getByRole("link", { name: /^Page 4/ })), true);
    } finally {
      await done(context);
    }
  });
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
      const bree = lineOf(page, "Bree");
      await openLine(bree);
      const again = bree.getByRole("button", { name: /^Share again: / }).first();
      await again.scrollIntoViewIfNeeded();
      const middle = async (control: Locator) => {
        const box = (await control.boundingBox())!;
        return [box.x + box.width / 2, box.y + box.height / 2] as const;
      };
      const spot = await middle(again);
      // The row takes no press for a moment after its line opened.
      await new Promise((r) => setTimeout(r, PRESS_AGAIN_MS));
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
      // Nor does the page take a press for a moment after the picker has closed.
      await pastDoubleTap(page);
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

  test("no choice among ten Players moves a row of its picker, Cancel or the right end of the button that shares, though the widest names have the fewest letters", async () => {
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
      const picker = await openAgain(page, LAPTOP, lineOf(page, "The party"), "Ledger");
      const boxes = async () => {
        // The list may scroll, so each place is read from its top.
        await picker.evaluate((el: { scrollTop: number }) => (el.scrollTop = 0));
        const at: string[] = [];
        for (const control of await picker.locator("input, button").all()) {
          const { x, y, width, height } = (await control.boundingBox())!;
          // On a laptop the button that shares is as wide as its words, which change with the choice.
          const across = /^Share with/.test((await control.textContent()) ?? "") ? [x + width] : [x, width];
          at.push([...across, y, height].map((n) => n.toFixed(2)).join(" "));
        }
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
      const list = lineOf(page, "Bree");
      await openLine(list);
      for (const [entry, picked] of [
        ["Ledger", ["Bree", "Corin"]],
        ["Mira Vell", ["Bree"]],
        ["Mira Vell, secret: The ledgers are forged.", ["Bree"]],
        ["Mira Vell, status: Dead", ["Bree"]],
      ] as const) {
        const picker = await openAgain(page, PHONE, list, entry);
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
      const picker = await openAgain(page, PHONE, list, "Mira Vell, secret: The ledgers are forged.");
      await press(PHONE, picker.getByRole("button", { name: "Share with Bree", exact: true }));
      await page.getByRole("status").filter({ hasText: "Shared with Bree." }).waitFor();
      const { rows } = await db.query<{ audience: string; readers: string[] }>("select audience, readers from page_secrets where id = $1", [secret]);
      assert.deepEqual(rows, [{ audience: "chosen", readers: [bree] }]);
      assert.deepEqual(await stored(mira.id), { audience: "dms", readers: 0 });

      const party = await openAgain(page, PHONE, lineOf(page, "The party"), "Mira Vell");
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
      const bree = lineOf(page, "Bree");
      await openLine(bree);
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route(`**/api/campaigns/${w.id}/pages/${mira.id}`, async (route) => {
        await held;
        await route.continue();
      });
      const picker = await openAgain(page, PHONE, bree, "Mira Vell, secret: The ledgers are forged.");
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
      await picker.getByText(/^Now: Corin and you\. Hidden .+ ·\sby \S+\. Bree may remember\.$/).waitFor();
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
      const bree = lineOf(page, "Bree");
      await openLine(bree);
      const picker = await openAgain(page, PHONE, bree, "Ledger");
      await picker.getByText(/^Now: Corin and you/).waitFor();
      const trashed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/pages/${ledger.id}`);
      assert.equal(trashed.status, 204, await trashed.clone().text());
      await page.evaluate(SHOWN_AGAIN);
      await picker.waitFor({ state: "hidden" });
      await bree.getByText(/ ·\sIn the trash ·\smay remember$/).waitFor();
      assert.equal(await page.getByRole("button", { name: /^Share again/ }).count(), 0);
      assert.equal(await hasFocus(bree.getByRole("heading").getByRole("button")), true, "the focus is on her line, since the row offers nothing any more");
    } finally {
      await done(context);
    }
  });

  test("a Player who left before their Share again's picker opens is offered no share, and their line goes once the members are read again", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 4);
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      const corin = lineOf(page, "Corin");
      await openLine(corin);
      const again = corin.getByRole("button", { name: "Share again: Ledger", exact: true });
      await again.waitFor();
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[1]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, again);
      await page.getByText("Corin isn't a player here any more.", { exact: true }).waitFor();
      // The line leaves once the members are read again, which may be after the words above show.
      await corin.waitFor({ state: "detached" });
      await lineOf(page, "Bree").waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
    } finally {
      await done(context);
    }
  });

  test("a Player who left meets the audience route's refusal at Share again, and their line goes once the members are read again", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 1);
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      const corin = lineOf(page, "Corin");
      await openLine(corin);
      const picker = await openAgain(page, PHONE, corin, "Ledger");
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[1]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, picker.getByRole("button", { name: "Share with Corin", exact: true }));
      // Refused as no Player now, as a refused read of the list is, and the members are read again without Corin.
      await page.getByText("Corin isn't a player here any more.", { exact: true }).waitFor();
      assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });
      await corin.waitFor({ state: "detached" });
      await lineOf(page, "Bree").waitFor();
      await layoutOk(page, PHONE, "who-knows-what-left");
    } finally {
      await done(context);
    }
  });

  test("a refusal that lands after the DM shared from another member's list takes its own line away and says why, and leaves the other's row with Undo as it was", async () => {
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
      const [bree, corin] = [lineOf(page, "Bree"), lineOf(page, "Corin")];
      await openLine(bree);
      const held = await openAgain(page, LAPTOP, bree, "Ledger");
      await held.getByRole("button", { name: "Share with Bree", exact: true }).click();
      await held.getByRole("button", { name: "Cancel" }).click();
      // Bree leaves, so the held share will be refused naming her.
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[0]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await openLine(corin);
      await (await openAgain(page, LAPTOP, corin, "Corin's Map")).getByRole("button", { name: "Share with Corin", exact: true }).click();
      const undo = corin.getByRole("button", { name: "Undo: Shared with Corin. Corin's Map", exact: true });
      await undo.waitFor();
      await undo.focus();
      const refused = page.waitForResponse((res) => res.url().endsWith(`/pages/${p.ledger.id}/audience`));
      release();
      assert.equal((await refused).status(), 409);
      await page.getByText("Bree isn't a player here any more.", { exact: true }).waitFor();
      await bree.waitFor({ state: "detached" });
      assert.equal(await hasFocus(undo), true, "the words take no focus from what the DM went on to");
      // Corin's controller still stands: its Undo sends and lands.
      await undo.click();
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
      const bree = lineOf(page, "Bree");
      await openLine(bree);
      let picker = await openAgain(page, LAPTOP, bree, title);
      assert.deepEqual(await ticked(picker), ["Bree", ...before]);
      await change(w, idOf, made.id);
      const changed = await readers();
      await picker.getByRole("button", { name: "Share with Bree", exact: true }).click();
      const refused = picker.getByText("Who sees this page changed while this was open. Check it, then share again.", { exact: true });
      await refused.waitFor();
      // The refused share wrote nothing.
      assert.deepEqual(await readers(), changed);
      await poll(async () => assert.deepEqual(await ticked(picker), now));
      // Shut and opened again, the picker says nothing of what was refused before.
      await picker.getByRole("button", { name: "Cancel", exact: true }).click();
      picker = await openAgain(page, LAPTOP, bree, title);
      assert.equal(await refused.count(), 0);
      await poll(async () => assert.deepEqual(await ticked(picker), now));
      await picker.getByRole("button", { name: "Share with Bree", exact: true }).click();
      await bree.getByRole("button", { name: `Undo: Shared with Bree. ${title}`, exact: true }).waitFor();
      assert.deepEqual(await entriesOf(bree, "Hidden again"), [`${title} · Shared just now`]);
      assert.deepEqual(await readers(), now.map(idOf).sort());
    } finally {
      await done(context);
    }
  }

  test("another DM writes another Status while Share again's picker is open: the share for Bree is refused, the picker says the new one, and the next goes out with it (MFL-SOL-06, D-261225-14)", async () => {
    const w = await campaignWithCast();
    const bree = await accountId(w.players[PLAYER_NAMES.indexOf("Bree")]!);
    const mira = await newPage(w.dm, w.id, "person", "Mira Vell");
    const sets = async (status: string) => {
      const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/properties`, { trueValues: { status } });
      assert.equal(res.status, 200, await res.clone().text());
    };
    const stored = async () => (await db.query<{ value: unknown; audience: string }>("select value, audience from page_true_values where page_id = $1", [mira.id])).rows[0];
    const item = { kind: "field", key: "status" };
    await sets("dead");
    await share(w.dm, w.id, mira.id, { audience: "party" });
    for (const to of [{ audience: "chosen", readers: [bree] }, { audience: "dms" }]) await share(w.dm, w.id, mira.id, { ...to, item });
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      const list = lineOf(page, "Bree");
      await openLine(list);
      await list.getByText("Status: Dead", { exact: true }).waitFor();
      const picker = await openAgain(page, LAPTOP, list, "Mira Vell, status: Dead");
      await sets("missing");
      const share = picker.getByRole("button", { name: "Share with Bree", exact: true });
      const again = page.waitForResponse((res) => res.url().endsWith(`/who-knows-what?member=${bree}`));
      await share.click();
      await picker.getByText("Mira Vell, or who sees it, changed since this list was read. Check it, then share it again.", { exact: true }).waitFor();
      assert.deepEqual(await stored(), { value: "missing", audience: "dms" });
      // The list is read again behind it, so the same press goes out with the value as it is now.
      await again;
      await picker.getByText("Status: Missing", { exact: true }).waitFor();
      await list.getByText("Status: Missing", { exact: true }).waitFor();
      // Bree read "Dead" and never this one.
      for (const at of [picker, list]) await at.getByText(/may remember an\solder\svalue\.?$/).waitFor();
      await share.click();
      await picker.waitFor({ state: "hidden" });
      assert.deepEqual(await stored(), { value: "missing", audience: "chosen" });
    } finally {
      await done(context);
    }
  });

  test("another DM shares a Status with Bree while Share again's picker of its page is open: the share is refused, the picker counts what goes out with the page, and the next takes it along (D-261225-17)", async () => {
    const w = await campaignWithCast();
    const bree = await accountId(w.players[PLAYER_NAMES.indexOf("Bree")]!);
    const mira = await newPage(w.dm, w.id, "person", "Mira Vell");
    const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/properties`, { trueValues: { status: "dead" } });
    assert.equal(res.status, 200, await res.clone().text());
    for (const to of [{ audience: "chosen", readers: [bree] }, { audience: "dms" }]) await share(w.dm, w.id, mira.id, to);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      const list = lineOf(page, "Bree");
      await openLine(list);
      const picker = await openAgain(page, LAPTOP, list, "Mira Vell");
      const goes = picker.getByText("Bree: 1 value, once they see the page", { exact: true });
      assert.equal(await goes.count(), 0);
      await share(w.dm, w.id, mira.id, { audience: "chosen", readers: [bree], item: { kind: "field", key: "status" } });
      const press = picker.getByRole("button", { name: "Share with Bree", exact: true });
      await press.click();
      await picker.getByText("Who sees Status changed while this was open. Check it, then share again.", { exact: true }).waitFor();
      assert.deepEqual(await stored(mira.id), { audience: "dms", readers: 0 });
      await goes.waitFor();
      await press.click();
      await picker.waitFor({ state: "hidden" });
      assert.deepEqual(await stored(mira.id), { audience: "chosen", readers: 1 });
    } finally {
      await done(context);
    }
  });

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
      const entries = lineOf(page, "The party").getByRole("list", { name: "Reads now", exact: true }).getByRole("listitem");
      const more = page.getByRole("button", { name: "Show more", exact: true });
      await more.waitFor();
      // The rest of what is read first, which promises no number while more may follow it.
      assert.equal(await entries.count(), 4);
      await press(PHONE, more);
      await entries.nth(99).waitFor();
      assert.equal(await entries.count(), 100);
      const { x, y } = await spotOf(more);
      const spot = [x, y] as const;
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
      // The list is read again from the top, as deep as it stood open, with Show more to go on.
      await page.locator(`a[href$="${cursor}"]`).waitFor({ state: "detached" });
      assert.equal(await entries.count(), 200);
      await more.waitFor();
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

  test("the Undo beside a page's box goes when the campaign is archived, and stays gone when it reopens (OPUS-5)", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await page.getByRole("button", { name: "Who sees this page: Only you", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "Who sees this page" });
      await picker.getByRole("radio", { name: /^The party/ }).click();
      await picker.getByRole("button", { name: "Share with the party", exact: true }).click();
      await picker.waitFor({ state: "hidden" });
      const undo = page.getByRole("button", { name: "Undo: Shared with the party.", exact: true });
      await undo.waitFor();
      // Another DM archives the campaign, and the tab reads it again when it is shown again.
      await db.query("update campaigns set archived_at = now() where id = $1", [w.id]);
      await page.evaluate(SHOWN_AGAIN);
      await page.getByText("This campaign is archived, so it's read only for everyone.").first().waitFor();
      await undo.waitFor({ state: "detached" });
      // And reopens it.
      await db.query("update campaigns set archived_at = null where id = $1", [w.id]);
      await page.evaluate(SHOWN_AGAIN);
      await page.getByRole("button", { name: "Who sees this page: The party sees this page", exact: true }).waitFor();
      assert.equal(await page.getByRole("status").filter({ hasText: "Shared with the party." }).count(), 0, "what was said before the archive is gone");
      // The editor's bar keeps its own Undo.
      assert.equal(await page.getByRole("button", { name: /^Undo: / }).count(), 0);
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
    // Player who left, the 409 of the list of one who left, and the 400 of a cursor whose page went for good.
    const listOfNobody = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/who-knows-what\?member=[\w-]+\)$/;
    const refusedShare = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/audience\)$/;
    const staleCursor = /^Failed to load resource: the server responded with a status of 400 \(Bad Request\) \(\S+\/who-knows-what\?member=\S+&after=\S+\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => ![refusedShare, listOfNobody, staleCursor].some((known) => known.test(e))), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
