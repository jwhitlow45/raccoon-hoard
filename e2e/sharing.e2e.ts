import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import sharp from "sharp";
import type { Browser, BrowserContext, Locator, Page, Route } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { asShown } from "../server/fixtures/asShown.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkOverlaps, checkSideways, checkTargets } from "./layout.ts";

/**
 * Sharing a page in the browser (docs/design/m4-audiences.md, sections
 * 5.2, 5.3, 5.5 and 8, Appendix C, and section 12's Flows end to end and
 * Narrow screens for commit 3). A DM opens the audience picker from the
 * box under an 80-character title, shares the page with the party, then
 * hides it from all but five chosen Players, one with a 40-character
 * display name. Bree, one of them, reads it read only: no editor bar, no
 * page actions, who sees it in words that name no one else. The DM hides it
 * from Bree, undoes that, and reads the page's history in the panel. A
 * Viewer reads a party page read only. Each of their states is checked at
 * 320, 360 and 390 px, by taps, and at 768 and 1,280 px, for sideways
 * overflow, cut breadcrumbs and, on the phone, targets under 44 px and
 * fields under 16 px. Then, at one width each, a DM of an archived
 * campaign reads the history with no picker, and a DM whose picked Player
 * left picks again in the same picker. axe-core is not a dependency of this app, so these checks and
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
  await shots.take(page, `m4c-${name}-${size.width}`, { fullPage: !opts.dialog });
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
  // An open picker covers the page's own controls.
  if (!opts.dialog) assert.deepEqual(await checkOverlaps(page), [], `${name} at ${size.width} px`);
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

async function stored(pageId: string): Promise<{ audience: string; readers: number }> {
  const { rows } = await db.query<{ audience: string; readers: number }>("select audience, cardinality(readers)::int as readers from pages where id = $1", [pageId]);
  return rows[0]!;
}

/** A title of exactly 80 characters, the longest a title may be, ending in a letter. */
function longTitle(prefix: string): string {
  const title = `${prefix} the Harbormaster of Saltmere and Keeper of the Drowned Bells of the Lantern Road Vellmoor`.slice(0, 80);
  return title.endsWith(" ") ? `${title.slice(0, 79)}s` : title;
}

/** The DM, the five Players and a Viewer, made once and added to each campaign. */
let cast: { dm: TestAccount; players: TestAccount[]; viewer: TestAccount } | null = null;
/** An account makes 20 campaigns at most, and then another DM and their players take over. */
let castCampaigns = 0;

async function castOf(): Promise<NonNullable<typeof cast>> {
  if (cast !== null && castCampaigns < 20) return cast;
  castCampaigns = 0;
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
  castCampaigns += 1;
  const campaign = await newCampaign(server, c.dm, longCampaignName());
  for (const p of c.players) await addMember(campaign.id, p.email, "player");
  await addMember(campaign.id, c.viewer.email, "viewer");
  return { id: campaign.id, ...c };
}

function boxButton(page: Page, words: string): Locator {
  return page.getByRole("button", { name: `Who sees this page: ${words}`, exact: true });
}

async function openPicker(page: Page, size: Size, words: string, title: string): Promise<Locator> {
  await press(size, boxButton(page, words));
  const dialog = page.getByRole("dialog", { name: "Who sees this page", exact: true });
  await dialog.getByText(title, { exact: true }).waitFor();
  // Its choices and its history, since it opens without them where they take more than 300 ms.
  await dialog.getByRole("radio").first().waitFor();
  await dialog.getByText(/^Now: .*\. (Shared|Hidden|Not shared|.* once you restore) /).waitFor();
  return dialog;
}

/** Where each control of the picker stands in the window, by its name, to a hundredth of a pixel. A phone's button that shares fills its line, and a laptop's is as wide as its words, which change with the choice, so there its right end counts. */
async function places(picker: Locator, size: Size): Promise<Record<string, string>> {
  const at: Record<string, string> = {};
  for (const control of await picker.locator("input, button").all()) {
    const name = await control.evaluate((el: { tagName: string; labels: ArrayLike<{ textContent: string }> | null; textContent: string }) => (el.tagName === "BUTTON" ? (el.textContent === "Cancel" ? "Cancel" : "The button that shares") : el.labels![0]!.textContent));
    const box = (await control.boundingBox())!;
    const across = name === "The button that shares" && !size.phone ? [box.x + box.width] : [box.x, box.width];
    at[name] = [...across, box.y, box.height].map((n) => n.toFixed(2)).join(" ");
  }
  return at;
}

/** Taps, or clicks on a wide window, a spot of the window, whatever stands there now, as a finger that aimed before a move does. */
async function pressSpot(page: Page, size: Size, spot: { x: number; y: number }): Promise<void> {
  if (size.phone) await page.touchscreen.tap(spot.x, spot.y);
  else await page.mouse.click(spot.x, spot.y);
}

/** The box has the focus back once the picker closed, whatever closed it. */
async function focusOnBox(page: Page, words: string): Promise<void> {
  const box = boxButton(page, words);
  await waitFor(`the focus on ${words}`, async () => (await box.count()) === 1 && (await box.evaluate((el: { ownerDocument: { activeElement: unknown } }) => el === el.ownerDocument.activeElement)));
}

async function middleOf(control: Locator): Promise<{ x: number; y: number }> {
  const box = (await control.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const remember = "You can hide it again, but anyone who read it will remember.";
const mayRemember = "Anyone who already read it may remember it.";

/** A picture on a page, which its cover shows. */
async function giveCover(account: TestAccount, campaignId: string, pageId: string): Promise<void> {
  const at = `/api/campaigns/${campaignId}/pages/${pageId}`;
  const bytes = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 60, g: 110, b: 200 } } }).png().toBuffer();
  const sent = await fetch(`${server.origin}${at}/images`, {
    method: "POST",
    headers: { "content-type": "image/png", origin: server.origin, "sec-fetch-site": "same-origin", cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: new Uint8Array(bytes),
  });
  assert.equal(sent.status, 200, await sent.clone().text());
  const { image } = (await sent.json()) as { image: { id: string } };
  assert.equal((await api(account, "POST", `${at}/cover`, { cover: { image: image.id, x: 0.5, y: 0.5, description: "" } })).status, 200);
}

type Lines = { top: number; bottom: number };

/** Where the lines of each of these words begin and end, in a place that shows each once. */
function linesOf(within: Locator, words: string[]): Promise<Lines[]> {
  return Promise.all(
    words.map((one) =>
      within.getByText(one, { exact: true }).evaluate((el) => {
        const range = (globalThis as unknown as { document: { createRange(): { selectNodeContents(n: unknown): void; getBoundingClientRect(): { top: number; bottom: number } } } }).document.createRange();
        range.selectNodeContents(el);
        const { top, bottom } = range.getBoundingClientRect();
        return { top, bottom };
      }),
    ),
  );
}

describe("sharing a page, end to end", () => {
  for (const size of SIZES) {
    test(`a DM shares a page with the party and chosen players, a Player reads it read only, the DM hides it again and undoes that, and reads its history, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const title = longTitle(`Mira ${size.width}`);
      assert.equal(title.length, 80);
      const made = await newPage(w.dm, w.id, "person", title);
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        await boxButton(page, "Only you").waitFor();
        await layoutOk(page, size, "box");

        // Closed with nothing changed, by its button and by Escape.
        let picker = await openPicker(page, size, "Only you", title);
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
        await picker.waitFor({ state: "hidden" });
        await focusOnBox(page, "Only you");
        picker = await openPicker(page, size, "Only you", title);
        await page.keyboard.press("Escape");
        await picker.waitFor({ state: "hidden" });
        await focusOnBox(page, "Only you");

        // The party: a widening, with its line, then Undo beside the box.
        picker = await openPicker(page, size, "Only you", title);
        await press(size, picker.getByRole("radio", { name: /^The party/ }));
        await picker.getByText(`The party sees it the next time each player opens a page or comes back to the app. ${remember}`).waitFor();
        await layoutOk(page, size, "picker-party", { dialog: true });
        await press(size, picker.getByRole("button", { name: "Share with the party", exact: true }));
        await picker.waitFor({ state: "hidden" });
        await page.getByRole("status").filter({ hasText: "Shared with the party." }).waitFor();
        await page.getByRole("button", { name: "Undo: Shared with the party.", exact: true }).waitFor();
        await focusOnBox(page, "The party sees this page");
        assert.deepEqual(await stored(made.id), { audience: "party", readers: 0 });
        await layoutOk(page, size, "shared-party");

        // Five chosen Players from the party: a narrowing, so the line asks and the button hides.
        picker = await openPicker(page, size, "The party sees this page", title);
        await press(size, picker.getByRole("radio", { name: "Chosen players" }));
        for (const name of PLAYER_NAMES) await press(size, picker.getByRole("checkbox", { name, exact: true }));
        await picker.getByText(`Hide ${title} from everyone but 5 players? ${mayRemember}`).waitFor();
        await layoutOk(page, size, "picker-chosen", { dialog: true });
        await press(size, picker.getByRole("button", { name: "Hide from the others", exact: true }));
        await picker.waitFor({ state: "hidden" });
        await page.getByRole("status").filter({ hasText: "Hidden from everyone but 5 players." }).waitFor();
        await boxButton(page, "Shared with 5 players").waitFor();
        assert.deepEqual(await stored(made.id), { audience: "chosen", readers: 5 });

        // Bree reads it read only, and the words under the title name no one but her.
        const bree = await open(size, `/c/${w.id}/pages/${made.id}`, w.players[0]!);
        try {
          await bree.page.getByRole("heading", { level: 1, name: title }).waitFor();
          await bree.page.getByText("Shared with you", { exact: true }).waitFor();
          assert.equal(await bree.page.getByRole("textbox", { name: "Title" }).count(), 0, "no title field");
          assert.equal(await bree.page.getByRole("button", { name: "Page actions" }).count(), 0, "no page actions");
          assert.equal(await bree.page.getByRole("toolbar", { name: "Formatting" }).count(), 0, "no formatting bar");
          assert.equal(await bree.page.getByText(/any text to edit it/).count(), 0, "no hint to edit");
          assert.equal(await bree.page.getByRole("button", { name: /^Who sees this page/ }).count(), 0, "words, and no box");
          assert.equal(await bree.page.getByRole("list", { name: "History" }).count(), 0, "no history");
          const text = (await bree.page.locator("main").textContent()) ?? "";
          for (const other of PLAYER_NAMES.slice(1)) assert.ok(!text.includes(other), `${other} is not named to Bree`);
          await layoutOk(bree.page, size, "reader");
        } finally {
          await done(bree.context);
        }

        // Hidden from Bree, then Undo.
        picker = await openPicker(page, size, "Shared with 5 players", title);
        await press(size, picker.getByRole("checkbox", { name: "Bree", exact: true }));
        await picker.getByText(`Hide ${title} from Bree? ${mayRemember}`).waitFor();
        await press(size, picker.getByRole("button", { name: "Hide from Bree", exact: true }));
        await picker.waitFor({ state: "hidden" });
        const undo = page.getByRole("button", { name: "Undo: Hidden from Bree.", exact: true });
        await undo.waitFor();
        await layoutOk(page, size, "hidden-undo");
        await press(size, undo);
        await page.getByRole("status").filter({ hasText: `${title} is back as it was.` }).waitFor();
        await boxButton(page, "Shared with 5 players").waitFor();
        assert.deepEqual(await stored(made.id), { audience: "chosen", readers: 5 });

        // The history in the picker, newest first, under the change that led to who sees the page now.
        const again = await openPicker(page, size, "Shared with 5 players", title);
        await again.getByText(/^Now: .* ·\sby Ash$/).waitFor();
        await press(size, again.getByRole("button", { name: "Earlier changes", exact: true }));
        const history = again.getByRole("list", { name: "History" });
        await history.getByRole("listitem").first().filter({ hasText: /^Hidden from Bree ·\s/ }).waitFor();
        const lines = await history.getByRole("listitem").allTextContents();
        assert.equal(lines.length, 3);
        assert.match(lines[0]!, /^Hidden from Bree ·\s[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s[AP]M ·\sby Ash ·\sBree may remember$/);
        assert.match(lines[1]!, /^Hidden from everyone but 5 players ·\s.* ·\sby Ash ·\severyone but 5 players may remember$/);
        assert.match(lines[2]!, /^Shared with the party ·\s.* ·\sby Ash$/);
        await layoutOk(page, size, "history", { dialog: true });
        // The box says who sees the page, and the panel says it no second time.
        assert.equal(await page.getByRole("heading", { name: "Who sees this", exact: true }).count(), 0);
      } finally {
        await done(context);
      }
    });

    test(`Show more under a page's earlier changes gives the focus to the first change it brings, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const made = await newPage(w.dm, w.id, "lore", "The long pier");
      for (let i = 0; i < 7; i++) assert.equal((await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: i % 2 === 0 ? "party" : "dms" })).status, 200);
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        const picker = await openPicker(page, size, "The party sees this page", "The long pier");
        await press(size, picker.getByRole("button", { name: "Earlier changes", exact: true }));
        const rows = picker.getByRole("list", { name: "History" }).getByRole("listitem");
        await rows.nth(4).waitFor();
        assert.equal(await rows.count(), 5);
        await press(size, picker.getByRole("button", { name: "Show more", exact: true }));
        await waitFor("the sixth change with the focus", () => rows.nth(5).evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement) || null);
      } finally {
        await done(context);
      }
    });

    // The panel stands beside the text from 1,024 px.
    const beside = size.width >= 1024;
    test(`a player finds a page's facts ${beside ? "beside its text" : "between its title and its text, four of them and the rest on a tap"}, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const title = longTitle(`Mira Vell ${size.width}`);
      const mira = await newPage(w.dm, w.id, "character", title);
      const DOCKS = "The Docks of Saltmere under the Drowned Bell Tower and its Lantern";
      const docks = await newPage(w.dm, w.id, "place", DOCKS);
      // Nobody shares it, so a player reads its name with no link, on more than one line.
      const REEDS = "The Reed Runners of the Drowned Bells and the Lantern Road beyond Saltmere";
      const reeds = await newPage(w.dm, w.id, "faction", REEDS);
      const at = (id: string) => `/api/campaigns/${w.id}/pages/${id}`;
      for (const id of [mira.id, docks.id]) assert.equal((await api(w.dm, "POST", `${at(id)}/audience`, { audience: "party" })).status, 200);
      const fields = { status: "alive", class: "Rogue 5", played_by: "Corin", location: [{ pageId: docks.id }], factions: [{ pageId: reeds.id }] };
      const set = await api(w.dm, "POST", `${at(mira.id)}/properties`, { fields, otherNames: ["Harbormaster", "The Quiet One"], otherNamesBase: [] });
      assert.equal(set.status, 200, await set.clone().text());
      await giveCover(w.dm, w.id, docks.id);
      const text = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "She keeps the ledgers." }] }] };
      assert.equal((await api(w.dm, "POST", `${at(mira.id)}/body`, { baseRev: mira.bodyRev, saveId: crypto.randomUUID(), doc: text, newLinks: {} })).status, 200);
      const { context, page } = await open(size, `/c/${w.id}/pages/${mira.id}`, w.players[0]!);
      try {
        const panel = page.getByRole("complementary", { name: beside ? "Properties" : "Linked from" });
        await panel.getByText(/No page links here yet/).waitFor();
        const facts = page.getByRole("region", { name: "Details" });
        if (beside) {
          assert.equal(await facts.count(), 0);
          for (const words of ["Status", "Class and level", "Played by", "Location", "Factions"]) await panel.getByText(words, { exact: true }).waitFor();
          await panel.getByRole("link", { name: DOCKS }).waitFor();
          const words = await linesOf(panel, ["Class and level", "Rogue 5", "Factions", REEDS, "Other names"]);
          assert.ok(words[3]!.bottom - words[3]!.top > 30, "the faction's name takes two lines");
          const under = words[1]!.top - words[0]!.bottom;
          assert.ok(Math.abs(words[3]!.top - words[2]!.bottom - under) <= 1, `Factions stands ${words[3]!.top - words[2]!.bottom} px over its value, as Class and level does its own, ${under} px`);
          assert.ok(words[4]!.top - words[3]!.bottom >= 24, "and the next group a section below it");
          return await layoutOk(page, size, "facts");
        }
        assert.deepEqual(await facts.getByRole("term").allTextContents(), ["Class and level", "Played by", "Location", "Factions"]);
        assert.deepEqual(await facts.getByRole("definition").allTextContents(), ["Rogue 5", "Corin", DOCKS, REEDS]);
        assert.equal(await page.getByText("Alive", { exact: true }).count(), 1, "the Status stands under the title alone");
        for (const words of ["Details", "Location", "Other names"]) assert.equal(await panel.getByText(words, { exact: true }).count(), 0, words);
        const top = async (target: Locator) => (await target.boundingBox())!.y;
        const [klass, rogue, played, corin, location, docksName, factions, reedsName] = await linesOf(facts, ["Class and level", "Rogue 5", "Played by", "Corin", "Location", DOCKS, "Factions", REEDS]) as [Lines, Lines, Lines, Lines, Lines, Lines, Lines, Lines];
        assert.ok(docksName.bottom - docksName.top > 30, "the place's name takes two lines and isn't cut");
        const level = (label: Lines, value: Lines) => Math.round(label.top - value.top);
        assert.equal(level(location, docksName), level(klass, rogue), "a cover before the name leaves its label level with it");
        assert.equal(level(factions, reedsName), level(klass, rogue));
        const apart = corin.top - rogue.bottom;
        assert.ok(Math.abs(played.top - klass.bottom - (location.top - played.bottom)) <= 1 && Math.abs(reedsName.top - docksName.bottom - apart) <= 1, `every fact stands as far from the last, ${apart} px (${JSON.stringify([played, location, docksName, reedsName])})`);
        const body = page.getByText("She keeps the ledgers.");
        assert.ok((await top(page.getByRole("heading", { level: 1 }))) < (await top(facts)) && (await top(facts)) < (await top(body)));
        await layoutOk(page, size, "facts");
        const more = facts.getByRole("button", { name: "Show all details", exact: true });
        const before = await top(more);
        await press(size, more);
        await facts.getByText("Harbormaster · The Quiet One", { exact: true }).waitFor();
        assert.equal(await more.getAttribute("aria-expanded"), "true");
        assert.equal(await top(more), before, "the rest opens below what was tapped");
        await layoutOk(page, size, "facts-all");
        await press(size, more);
        await facts.getByText("Harbormaster · The Quiet One", { exact: true }).waitFor({ state: "detached" });
        await press(size, facts.getByRole("link", { name: DOCKS }));
        await page.getByRole("heading", { level: 1, name: DOCKS }).waitFor();
        assert.equal(await facts.count(), 0, "a page without facts has no empty box");
      } finally {
        await done(context);
      }
    });

    test(`a Viewer reads a party page read only, with who sees it in words, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const made = await newPage(w.dm, w.id, "place", longTitle(`The Docks ${size.width}`));
      const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" });
      assert.equal(res.status, 200, await res.clone().text());
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.viewer);
      try {
        await page.getByRole("heading", { level: 1, name: made.title }).waitFor();
        await page.getByText("The party sees this page", { exact: true }).waitFor();
        assert.equal(await page.getByText("Who sees this", { exact: true }).count(), 0, "said once, under the title");
        assert.equal(await page.getByRole("button", { name: "Page actions" }).count(), 0);
        assert.equal(await page.getByRole("toolbar", { name: "Formatting" }).count(), 0);
        assert.equal(await page.getByRole("button", { name: /^Who sees this page/ }).count(), 0);
        // A Viewer writes no page, so an empty Linked from says nothing of typing @ (OPUS-4).
        await page.getByRole("complementary").getByText("No page links here yet.", { exact: true }).waitFor();
        assert.equal(await page.getByText(/Type @ on another page/).count(), 0);
        await layoutOk(page, size, "viewer");
      } finally {
        await done(context);
      }
    });
  }

  test("a DM in a campaign with no Players can share with the party but picks no Players", async () => {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const campaign = await newCampaign(server, dm, longCampaignName());
    const made = await newPage(dm, campaign.id, "lore", "Ledger");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${made.id}`, dm);
    try {
      const picker = await openPicker(page, PHONE, "Only you", "Ledger");
      await picker.getByText("No players yet. Invite them from Members.").waitFor();
      assert.equal(await picker.getByRole("radio", { name: "Chosen players" }).isDisabled(), true);
      assert.equal(await picker.getByRole("radio", { name: /^The party/ }).isDisabled(), false);
      assert.equal(await picker.getByRole("button", { name: "Share", exact: true }).isDisabled(), true, "nothing to share until an audience is picked");
      await layoutOk(page, PHONE, "picker-no-players", { dialog: true });
      await press(PHONE, picker.getByRole("button", { name: "Cancel" }));
      await picker.waitFor({ state: "hidden" });
      assert.deepEqual(await stored(made.id), { audience: "dms", readers: 0 });
    } finally {
      await done(context);
    }
  });
});

describe("the audience picker holds still", () => {
  test("two Players ticked one after the other where they stood before the first tick are the two picked and shared with, on a phone", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const picker = await openPicker(page, PHONE, "Only you", "Ledger");
      await press(PHONE, picker.getByRole("radio", { name: "Chosen players" }));
      const spots = [await middleOf(picker.getByRole("checkbox", { name: "Corin", exact: true })), await middleOf(picker.getByRole("checkbox", { name: "Dana", exact: true }))];
      for (const spot of spots) await pressSpot(page, PHONE, spot);
      const ticked: string[] = [];
      for (const name of PLAYER_NAMES) if (await picker.getByRole("checkbox", { name, exact: true }).isChecked()) ticked.push(name);
      assert.deepEqual(ticked, ["Corin", "Dana"]);
      await press(PHONE, picker.getByRole("button", { name: "Share with 2 players", exact: true }));
      await picker.waitFor({ state: "hidden" });
      const { rows } = await db.query<{ email: string }>("select u.email from pages p join users u on u.id = any(p.readers) where p.id = $1", [made.id]);
      assert.deepEqual(rows.map((r) => r.email).sort(), [w.players[1]!.email, w.players[2]!.email].sort());
    } finally {
      await done(context);
    }
  });

  test("Space pressed twice on the box opens the picker and changes no choice in it, on a wide window", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    assert.equal((await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" })).status, 200);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const picker = page.getByRole("dialog", { name: "Who sees this page" });
      const party = picker.getByRole("radio", { name: /^The party/ });
      const onlyYou = picker.getByRole("radio", { name: /^Only you/ });
      await boxButton(page, "The party sees this page").focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await holdClock(page);
      await page.keyboard.press("Space");
      // The focus goes to the picker's first choice, which a second Space would take.
      await waitFor("the first choice with the focus", async () => (await onlyYou.count()) === 1 && (await onlyYou.evaluate((el: { ownerDocument: { activeElement: unknown } }) => el === el.ownerDocument.activeElement)) || null);
      await page.keyboard.press("Space");
      await sleep(200);
      assert.equal(await party.isChecked(), true);
      await pastDoubleTap(page);
      await page.keyboard.press("Space");
      await waitFor("a press that counts", () => onlyYou.isChecked());
    } finally {
      await done(context);
    }
  });

  for (const size of [SIZES[0]!, PHONE, LAPTOP]) {
    test(`every row and button of the picker keeps its place on each choice, from each audience, with a name of 40 characters, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const { rows } = await db.query<{ id: string }>("select id from users where email = any($1)", [w.players.slice(2).map((p) => p.email)]);
      const title = longTitle(`Mira still ${size.width}`);
      const made = await newPage(w.dm, w.id, "person", title);
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        for (const [words, audience] of [
          ["Only you", { audience: "dms" }],
          ["The party sees this page", { audience: "party" }],
          ["Shared with 3 players", { audience: "chosen", readers: rows.map((r) => r.id) }],
        ] as const) {
          assert.equal((await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, audience)).status, 200);
          await page.reload();
          const picker = await openPicker(page, size, words, title);
          const box = (name: string) => picker.getByRole("checkbox", { name, exact: true });
          const at = await places(picker, size);
          // A change of it would stop the next tap for a moment, as a move does.
          const height = () => picker.evaluate((el: { firstElementChild: { offsetHeight: number } }) => el.firstElementChild.offsetHeight);
          const tall = await height();
          const choices: Array<[string, Locator]> = [
            ["the party", picker.getByRole("radio", { name: /^The party/ })],
            ["chosen players", picker.getByRole("radio", { name: "Chosen players" })],
            ...[...PLAYER_NAMES, ...PLAYER_NAMES].map((name): [string, Locator] => [name, box(name)]),
            ["only you", picker.getByRole("radio", { name: /^Only you/ })],
            // A tap on a Player under another choice picks Chosen players with that one alone.
            ["Corin, from only you", box("Corin")],
          ];
          for (const [name, control] of choices) {
            await press(size, control);
            // The list scrolls on a small phone, so each place is read from its top.
            await picker.evaluate((el: { scrollTop: number }) => (el.scrollTop = 0));
            assert.deepEqual(await places(picker, size), at, `from ${words}, after ${name}`);
            assert.equal(await height(), tall, `the content's height, from ${words}, after ${name}`);
          }
          assert.equal(Object.keys(at).length, 3 + PLAYER_NAMES.length + 2, "every Player shows from the start");
          assert.deepEqual(await Promise.all(PLAYER_NAMES.map((name) => box(name).isChecked())), PLAYER_NAMES.map((name) => name === "Corin"));
          assert.equal(await picker.getByRole("radio", { name: "Chosen players" }).isChecked(), true);
          await layoutOk(page, size, `picker-still-${audience.audience}`, { dialog: true });
          await press(size, picker.getByRole("button", { name: "Cancel" }));
          await picker.waitFor({ state: "hidden" });
        }
      } finally {
        await done(context);
      }
    });
  }
});

/** A page of a DM of their own with three Players, few enough that a phone's picker stands under its greatest height and grows upward. */
async function smallTable(): Promise<{ id: string; dm: TestAccount; players: Record<string, string>; made: PageAnswer }> {
  await clearLoopbackLimits();
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const { id } = await newCampaign(server, dm, longCampaignName());
  const players: Record<string, string> = {};
  for (const displayName of ["Bree", "Corin", "Dana"]) {
    const { email } = await signedUpAccount(server, { displayName });
    await addMember(id, email, "player");
    players[displayName] = (await db.query<{ id: string }>("select id from users where email = $1", [email])).rows[0]!.id;
  }
  return { id, dm, players, made: await newPage(dm, id, "lore", "Ledger") };
}

describe("a history that comes in late", () => {
  test("keeps no share waiting, and as it moves the Players' rows no tap picks the one that came up, on a phone", async () => {
    const { made, ...w } = await smallTable();
    // Shared and hidden again, so its history brings **Earlier changes** under the Players' rows.
    for (const audience of ["party", "dms"]) assert.equal((await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience })).status, 200);
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const held: Route[] = [];
      await context.route(`**/pages/${made.id}/history`, (route) => {
        held.push(route);
      });
      await page.reload();
      await press(PHONE, boxButton(page, "Only you"));
      const picker = page.getByRole("dialog", { name: "Who sees this page" });
      await press(PHONE, picker.getByRole("checkbox", { name: "Bree", exact: true }));
      assert.equal(await picker.getByRole("button", { name: "Share with Bree", exact: true }).isDisabled(), false);
      await holdClock(page);
      const spot = await middleOf(picker.getByRole("checkbox", { name: "Corin", exact: true }));
      for (const route of held) await route.continue();
      await picker.getByRole("button", { name: "Earlier changes", exact: true }).waitFor();
      const dana = (await picker.getByRole("checkbox", { name: "Dana", exact: true }).boundingBox())!;
      assert.ok(spot.y > dana.y && spot.y < dana.y + dana.height, `Dana's box came up where Corin's was (${JSON.stringify({ spot, dana })})`);
      await pressSpot(page, PHONE, spot);
      await sleep(200);
      assert.equal(await picker.getByRole("checkbox", { name: "Dana", exact: true }).isChecked(), false);
      await pastDoubleTap(page);
      await pressSpot(page, PHONE, spot);
      await waitFor("a tap that counts", () => picker.getByRole("checkbox", { name: "Dana", exact: true }).isChecked());
      // The newest change stands in the line of who sees it now, and what came before opens under its button.
      await picker.getByText(/^Now: only you\. Hidden /).waitFor();
      await pastDoubleTap(page);
      await press(PHONE, picker.getByRole("button", { name: "Earlier changes", exact: true }));
      assert.deepEqual((await picker.getByRole("listitem").allTextContents()).map((words) => words.split(" ·")[0]), ["Shared with the party"]);
    } finally {
      await done(context);
    }
  });

  test("holds the picker back for 300 ms at most, the Players' answer within them or not", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const held: Route[] = [];
      await context.route(`**/pages/${made.id}/history`, () => undefined);
      await context.route(`**/api/campaigns/${w.id}/members`, (route) => void held.push(route));
      await page.reload();
      const box = await middleOf(boxButton(page, "Only you"));
      await holdClock(page);
      await pressSpot(page, PHONE, box);
      const picker = page.locator("dialog").filter({ hasText: "Who sees this page" });
      await picker.waitFor({ state: "attached" });
      await page.clock.runFor(250);
      assert.equal(await picker.isVisible(), false);
      await waitFor("the Players asked for", () => held.length > 0 || null);
      for (const route of held) await route.continue();
      await picker.locator("input[type=checkbox]").first().waitFor({ state: "attached" });
      assert.equal(await picker.isVisible(), false);
      await page.clock.runFor(50);
      await picker.waitFor();
    } finally {
      await done(context);
    }
  });
});

describe("what comes in while the audience picker is open", () => {
  const names = async (picker: Locator, which: string): Promise<string[]> => picker.locator(`input[type=checkbox]${which}`).evaluateAll((boxes: Array<{ labels: ArrayLike<{ textContent: string }> }>) => boxes.map((box) => box.labels[0]!.textContent));

  /** Taps `spot`, where the first named Player's box stood and the second one's stands now, which picks nobody, and then once more, which counts. */
  async function picksNobody(page: Page, picker: Locator, spot: { x: number; y: number }, now: string): Promise<void> {
    const box = (await picker.getByRole("checkbox", { name: now, exact: true }).boundingBox())!;
    assert.ok(spot.y > box.y && spot.y < box.y + box.height, `${now}'s box came up to the spot (${JSON.stringify({ spot, box })})`);
    const before = await names(picker, ":checked");
    await pressSpot(page, PHONE, spot);
    await sleep(200);
    assert.deepEqual(await names(picker, ":checked"), before);
    await pastDoubleTap(page);
    await pressSpot(page, PHONE, spot);
    await waitFor("a tap that counts", async () => (await names(picker, ":checked")).includes(now) !== before.includes(now) || null);
  }

  test("with another DM, the box and its spoken name say Only the DMs, and the picker, the Status under the title and a list's Status name that DM too, and a list names the player a Status is shared with (D-261225-19)", async () => {
    const w = await smallTable();
    const other = await signedUpAccount(server, { displayName: "Wren" });
    await addMember(w.id, other.email, "dm");
    const mira = await newPage(w.dm, w.id, "person", "Mira Vell");
    for (const change of [{ fields: { status: "alive" } }, { trueValues: { status: "dead" } }]) assert.equal((await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/properties`, change)).status, 200);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${mira.id}`, w.dm);
    try {
      assert.equal(((await boxButton(page, "Only the DMs").textContent()) ?? "").trim(), "Only the DMs");
      const picker = await openPicker(page, LAPTOP, "Only the DMs", "Mira Vell");
      await picker.getByText("Now: only you and the other DMs. Not shared yet.", { exact: true }).waitFor();
      await picker.getByText("Only you and the other DMs see it.", { exact: true }).waitFor();
      await press(LAPTOP, picker.getByRole("button", { name: "Cancel", exact: true }));
      await page.getByRole("main").getByText(", only you and the other DMs see it").waitFor();
      await page.goto(`${server.origin}/c/${w.id}/people`);
      await page.getByRole("link", { name: /Mira Vell/ }).getByText(", only you and the other DMs see it").waitFor();
      // Shared with one Player, the list names her rather than say it as if everybody knew, but not before she can read the page.
      const shares = async (body: object) => {
        const read = (await (await api(w.dm, "GET", `/api/campaigns/${w.id}/pages/${mira.id}`)).json()) as { page: PageAnswer };
        const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${mira.id}/audience`, asShown(read.page, body));
        assert.equal(res.status, 200, await res.clone().text());
        await page.reload();
      };
      const row = page.getByRole("link", { name: /Mira Vell/ });
      await shares({ audience: "chosen", readers: [w.players.Bree!], item: { kind: "field", key: "status" } });
      await row.getByText(", only you and the other DMs see it").waitFor();
      assert.equal(await row.getByText(/shared with/i).count(), 0, "Bree can't read the page, so she knows no Status of it");
      await shares({ audience: "party" });
      await row.getByText(", shared with Bree").waitFor();
      await shares({ audience: "chosen", readers: [w.players.Bree!] });
      await row.getByText("Shared with Bree", { exact: true }).waitFor();
      assert.equal(await row.getByText(/, (shared with|only you)/).count(), 0, "everybody who sees the page sees its Status");
    } finally {
      await done(context);
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    test(`with another DM, every label of what only the DMs read says Only the DMs, at ${size.width} px (D-261225-19)`, async () => {
      const w = await smallTable();
      const other = await signedUpAccount(server, { displayName: "Wren" });
      await addMember(w.id, other.email, "dm");
      const mira = await newPage(w.dm, w.id, "person", "Mira Vell");
      const dock = await newPage(w.dm, w.id, "place", "The Docks");
      const secret = { type: "secret", attrs: { id: randomUUID() }, content: [{ type: "paragraph", content: [{ type: "text", text: "She sold the map." }] }] };
      const at = `/api/campaigns/${w.id}/pages/${mira.id}`;
      assert.equal((await api(w.dm, "POST", `${at}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "paragraph" }, secret] }, newLinks: {} })).status, 200);
      assert.equal((await api(w.dm, "POST", `${at}/properties`, { fields: { status: "alive", location: [{ pageId: dock.id }] } })).status, 200);
      assert.equal((await api(w.dm, "POST", `${at}/properties`, { trueValues: { status: "dead", location: [{ pageId: dock.id }] } })).status, 200);
      const { context, page } = await open(size, `/c/${w.id}/pages/${mira.id}`, w.dm);
      const main = page.getByRole("main");
      const alone = () => main.getByText(/^only you( see)?$/i).count();
      try {
        await detailsOf(page, (line) => press(size, line));
        for (const what of ["this page", "this secret", "Status", "Location"]) {
          const name = `Who sees ${what}: Only the DMs`;
          const label = main.getByRole("button", { name, exact: true });
          await label.waitFor();
          assert.equal((await label.innerText()).trim(), "Only the DMs", name);
        }
        await main.getByRole("group", { name: "Secret: Only the DMs", exact: true }).waitFor();
        await main.getByRole("combobox", { name: "Status, only the DMs", exact: true }).waitFor();
        const add = main.getByRole("button", { name: "Add Factions only the DMs see", exact: true });
        assert.equal((await add.innerText()).trim(), "Only the DMs see");
        await main.getByText("Only the DMs: 1 secret, 2 values", { exact: true }).waitFor();
        assert.equal(await alone(), 0);
        await layoutOk(page, size, `only-the-dms-${size.width}`);
        // The picker's first choice, then the row that makes a page.
        const picker = await openPicker(page, size, "Only the DMs", "Mira Vell");
        await picker.getByRole("radio", { name: /^Only the DMs/ }).waitFor();
        await press(size, picker.getByRole("button", { name: "Cancel", exact: true }));
        await press(size, main.getByRole("button", { name: "Add Factions", exact: true }));
        await page.keyboard.type("The Tarn Watch");
        await page.getByRole("option", { name: /^Create .*Only the DMs$/ }).waitFor();
        await page.goto(`${server.origin}/c/${w.id}/people`);
        await page.getByRole("link", { name: /Mira Vell/ }).getByText("Only the DMs", { exact: true }).waitFor();
        await page.goto(`${server.origin}/c/${w.id}`);
        await page.getByRole("complementary", { name: "Who sees what" }).getByText("Only the DMs", { exact: true }).waitFor();
        assert.equal(await alone(), 0);
      } finally {
        await done(context);
      }
    });
  }

  test("the picker counts the DMs and reads the history as it opens, so another DM and that DM's change are in its line", async () => {
    const w = await smallTable();
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.made.id}`, w.dm);
    try {
      await boxButton(page, "Only you").waitFor();
      // The campaign is read again as it was before the other DM joined, so only the picker's own read can count that DM.
      const alone: unknown = await (await api(w.dm, "GET", `/api/campaigns/${w.id}`)).json();
      await page.route(`**/api/campaigns/${w.id}`, (route) => route.fulfill({ json: alone }));
      const other = await signedUpAccount(server, { displayName: "Wren" });
      await addMember(w.id, other.email, "dm");
      assert.equal((await api(other, "POST", `/api/campaigns/${w.id}/pages/${w.made.id}/audience`, { audience: "chosen", readers: [w.players.Bree] })).status, 200);
      // The page is read again, and its history as it was before that change.
      const history = `**/api/campaigns/${w.id}/pages/${w.made.id}/history`;
      await page.route(history, (route) => route.fulfill({ json: { changes: [], trimmed: false } }));
      await page.evaluate(() => {
        const { document, Event } = globalThis as unknown as { document: { dispatchEvent(e: object): void }; Event: new (type: string) => object };
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await boxButton(page, "Shared with Bree").waitFor();
      await page.unroute(history);
      const picker = await openPicker(page, LAPTOP, "Shared with Bree", "Ledger");
      await picker.getByText(/^Now: Bree and the DMs\. Shared .* ·\sby Wren$/).waitFor();
    } finally {
      await done(context);
    }
  });

  test("a share made on a screen that shows an older audience is refused with nothing changed, and the picker shows who sees the page now and shares what is picked then (MFL-SOL-05)", async () => {
    const w = await smallTable();
    const other = await signedUpAccount(server, { displayName: "Wren" });
    await addMember(w.id, other.email, "dm");
    const by = async (account: TestAccount, body: Record<string, unknown>) => assert.equal((await api(account, "POST", `/api/campaigns/${w.id}/pages/${w.made.id}/audience`, body)).status, 200);
    await by(w.dm, { audience: "party" });
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.made.id}`, w.dm);
    try {
      const picker = await openPicker(page, LAPTOP, "The party sees this page", "Ledger");
      // Another DM hides the page, which this screen hasn't heard of. Its share would leave an Undo that gives the page to the party again.
      await by(other, { audience: "dms" });
      await press(LAPTOP, picker.getByRole("checkbox", { name: "Bree", exact: true }));
      await press(LAPTOP, picker.getByRole("button", { name: "Hide from the others", exact: true }));
      await picker.getByText("Who sees this page changed while this was open. Check it, then try again.", { exact: true }).waitFor();
      assert.deepEqual(await stored(w.made.id), { audience: "dms", readers: 0 }, "the other DM's choice stands");
      await picker.getByText(/^Now: only you and the other DMs\. /).waitFor();
      assert.deepEqual(await names(picker, ":checked"), ["Bree"], "what was picked is still picked");
      await press(LAPTOP, picker.getByRole("button", { name: "Share with Bree", exact: true }));
      await boxButton(page, "Shared with Bree").waitFor();
      await press(LAPTOP, page.getByRole("button", { name: "Undo: Shared with Bree.", exact: true }));
      await boxButton(page, "Only the DMs").waitFor();
      assert.deepEqual(await stored(w.made.id), { audience: "dms", readers: 0 }, "and its Undo goes back to what that replaced");
    } finally {
      await done(context);
    }
  });

  test("the picker says how many DMs there are as its box does, by whichever read counted them last", async () => {
    const w = await smallTable();
    const [wren, ivo] = [await signedUpAccount(server, { displayName: "Wren" }), await signedUpAccount(server, { displayName: "Ivo" })];
    await addMember(w.id, wren.email, "dm");
    await addMember(w.id, ivo.email, "player");
    const setRole = (who: TestAccount, role: string) => db.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = (select id from users where email = $2)", [w.id, who.email, role]);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.made.id}`, w.dm);
    try {
      const box = page.getByRole("button", { name: "Who sees this page: Only the DMs", exact: true });
      await box.waitFor();
      // The picker's own read of the members knows that Wren plays now, which the campaign's read before it doesn't.
      await setRole(wren, "player");
      const picker = await openPicker(page, LAPTOP, "Only the DMs", "Ledger");
      await picker.getByText(/^Now: only you\. /).waitFor();
      await press(LAPTOP, picker.getByRole("button", { name: "Cancel" }));
      await page.getByRole("button", { name: "Who sees this page: Only you", exact: true }).waitFor();
      // Then the campaign's read knows better.
      await setRole(wren, "dm");
      await setRole(ivo, "dm");
      await page.evaluate(() => {
        const { document, Event } = globalThis as unknown as { document: { dispatchEvent(e: object): void }; Event: new (type: string) => object };
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await box.waitFor();
      // The read that would tell the picker of it fails.
      await page.route(`**/api/campaigns/${w.id}/members`, (route) => route.abort());
      await press(LAPTOP, box);
      await picker.getByText(/^Now: only you and the other DMs\. /).waitFor();
    } finally {
      await done(context);
    }
  });

  test("in the trash the picker says that only the DMs read the page now, and who sees it once it is restored", async () => {
    const w = await smallTable();
    const at = `/api/campaigns/${w.id}/pages/${w.made.id}`;
    assert.equal((await api(w.dm, "POST", `${at}/audience`, { audience: "chosen", readers: [w.players.Bree] })).status, 200);
    assert.equal((await api(w.dm, "DELETE", at)).status, 204);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.made.id}`, w.dm);
    try {
      const picker = await openPicker(page, LAPTOP, "Shared with Bree", "Ledger");
      await picker.getByText("Now: only you. Bree sees it once you restore it.", { exact: true }).waitFor();
      await press(LAPTOP, picker.getByRole("radio", { name: /^The party/ }));
      await picker.getByText(/^The party sees it once you restore it\. /).waitFor();
    } finally {
      await done(context);
    }
  });

  test("another DM's change moves the rows as the tab shows again, and a tap where a Player stood picks nobody, on a phone", async () => {
    const w = await smallTable();
    const other = await signedUpAccount(server, { displayName: "Wren" });
    await addMember(w.id, other.email, "dm");
    const share = async (by: TestAccount, ...to: string[]) => assert.equal((await api(by, "POST", `/api/campaigns/${w.id}/pages/${w.made.id}/audience`, { audience: "chosen", readers: to.map((name) => w.players[name]) })).status, 200);
    await share(w.dm, "Bree");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${w.made.id}`, w.dm);
    try {
      const picker = await openPicker(page, PHONE, "Shared with Bree", "Ledger");
      await press(PHONE, picker.getByRole("checkbox", { name: "Dana", exact: true }));
      const corin = (await picker.getByRole("checkbox", { name: "Corin", exact: true }).boundingBox())!;
      // What the button that shares says from here on, whenever it is drawn anew.
      const primary = picker.getByRole("button", { name: /^(Share|Hide)/ });
      await primary.evaluate((el: { textContent: string }) => {
        type Win = { said: string[]; MutationObserver: new (run: () => void) => { observe(el: object, what: object): void } };
        const win = globalThis as unknown as Win;
        win.said = [el.textContent];
        new win.MutationObserver(() => void win.said.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
      });
      await holdClock(page);
      await share(other, "Bree", "Corin");
      await page.evaluate(() => {
        const { document, Event } = globalThis as unknown as { document: { dispatchEvent(e: object): void }; Event: new (type: string) => object };
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await picker.getByText(/^Now: Bree, Corin and the DMs\. Shared /).waitFor();
      await picker.getByRole("button", { name: "Earlier changes", exact: true }).waitFor();
      // Corin, whom the other DM added, joins the tick this one made.
      await waitFor("Corin ticked too", async () => (await names(picker, ":checked")).join() === "Bree,Corin,Dana" || null);
      // Never the old choice on the new audience, which would hide the page from Corin.
      assert.deepEqual([...new Set(await page.evaluate(() => (globalThis as unknown as { said: string[] }).said))], ["Share with Dana"]);
      await picksNobody(page, picker, { x: corin.x + corin.width / 2, y: corin.y + corin.height / 2 }, "Dana");
    } finally {
      await done(context);
    }
  });

  test("a Player whose name sorts last comes late and lifts the rows, and a tap where another stood picks nobody, on a phone", async () => {
    const w = await smallTable();
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${w.made.id}`, w.dm);
    try {
      // Read once, so the picker opens at once with the Players it knows and reads them again under that.
      const picker = await openPicker(page, PHONE, "Only you", "Ledger");
      await press(PHONE, picker.getByRole("button", { name: "Cancel" }));
      await picker.waitFor({ state: "hidden" });
      await addMember(w.id, (await signedUpAccount(server, { displayName: "Zora" })).email, "player");
      const held: Route[] = [];
      await context.route(`**/api/campaigns/${w.id}/members`, (route) => void held.push(route));
      await openPicker(page, PHONE, "Only you", "Ledger");
      const spot = await middleOf(picker.getByRole("checkbox", { name: "Bree", exact: true }));
      await holdClock(page);
      await waitFor("the Players asked for", () => held.length > 0 || null);
      for (const route of held) await route.continue();
      await picker.getByRole("checkbox", { name: "Zora", exact: true }).waitFor();
      await picksNobody(page, picker, spot, "Corin");
    } finally {
      await done(context);
    }
  });
});

describe("a second tap as the audience picker closes", () => {
  /** A page of a DM of their own, since an account makes 20 campaigns at most and the cast's DM needs theirs. */
  async function ledger(): Promise<{ id: string; dm: TestAccount; made: PageAnswer }> {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const { id } = await newCampaign(server, dm, longCampaignName());
    return { id, dm, made: await newPage(dm, id, "lore", "Ledger") };
  }

  /** Waits until the picker has closed, running the held clock a little at a time for the timers a share waits on, so the next tap comes right after. */
  async function closes(page: Page, picker: Locator): Promise<void> {
    await waitFor("the picker closed", async () => {
      if (!(await picker.isVisible())) return true;
      await page.clock.runFor(50);
      return null;
    });
  }

  for (const size of [SIZES[0]!, PHONE, LAPTOP]) {
    test(`reaches nothing behind it where Cancel or Share was, at ${size.width} px`, async () => {
      const { made, ...w } = await ledger();
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await page.evaluate(() => {
          const win = globalThis as unknown as { reached: number; document: { addEventListener(type: string, run: (e: { target: { closest(name: string): unknown } }) => void, capture: boolean): void } };
          win.reached = 0;
          win.document.addEventListener("click", (e) => void (e.target.closest("dialog") === null && win.reached++), true);
        });
        const reached = () => page.evaluate(() => (globalThis as unknown as { reached: number }).reached);
        const picker = await openPicker(page, size, "Only you", "Ledger");
        await holdClock(page);
        for (const name of ["Cancel", "Share with the party"]) {
          if (name !== "Cancel") {
            await pastDoubleTap(page);
            await openPicker(page, size, "Only you", "Ledger");
            await pastDoubleTap(page);
            await press(size, picker.getByRole("radio", { name: /^The party/ }));
          }
          const before = await reached();
          const spot = await middleOf(picker.getByRole("button", { name, exact: true }));
          await pressSpot(page, size, spot);
          await closes(page, picker);
          await pressSpot(page, size, spot);
          await sleep(200);
          assert.equal(await reached(), before, `after ${name}`);
        }
        assert.deepEqual(await stored(made.id), { audience: "party", readers: 0 });
      } finally {
        await done(context);
      }
    });
  }
});

describe("sharing's review fixes", () => {
  test("a change from one Player to another says who gets the page and who loses it, before and after, on a phone", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [w.players[0]!.email]);
    assert.equal((await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "chosen", readers: [rows[0]!.id] })).status, 200);
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const picker = await openPicker(page, PHONE, "Shared with Bree", "Ledger");
      await press(PHONE, picker.getByRole("checkbox", { name: "Corin", exact: true }));
      await press(PHONE, picker.getByRole("checkbox", { name: "Bree", exact: true }));
      await picker.getByText("Corin sees it the next time Corin opens a page or comes back to the app. Bree no longer sees it. Anyone who read it will remember.", { exact: true }).waitFor();
      await layoutOk(page, PHONE, "picker-share-and-hide", { dialog: true });
      await press(PHONE, picker.getByRole("button", { name: "Share and hide", exact: true }));
      await page.getByRole("status").filter({ hasText: "Shared with Corin and hidden from Bree." }).waitFor();
      await boxButton(page, "Shared with Corin").waitFor();
    } finally {
      await done(context);
    }
  });


  test("a DM of an archived campaign reads a page's history in the panel, with who sees it as words and no hint to link the page", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" });
    assert.equal(res.status, 200, await res.clone().text());
    await db.query("update campaigns set archived_at = now() where id = $1", [w.id]);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await page.getByRole("heading", { level: 1, name: "Ledger" }).waitFor();
      // History reads for any DM, and the picker only for one who writes the page (M4C-SOL-02, OPUS-1).
      const panel = await detailsOf(page);
      const history = panel.getByRole("list", { name: "History" });
      await history.getByRole("listitem").first().waitFor();
      assert.deepEqual((await history.getByRole("listitem").allTextContents()).map((line) => line.replace(/ ·\s.* ·\s/, " · ")), ["Shared with the party · by Ash"]);
      await page.getByText("The party sees this page", { exact: true }).first().waitFor();
      assert.equal(await page.getByRole("button", { name: /^Who sees this page/ }).count(), 0, "no picker in an archived campaign");
      await panel.getByText("No page links here yet.", { exact: true }).waitFor();
      await layoutOk(page, LAPTOP, "archived-history");
    } finally {
      await done(context);
    }
  });

  test("after a picked Player leaves, the DM picks another and shares without closing the picker", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "quest", "The Drowned Bells");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      const picker = await openPicker(page, PHONE, "Only you", "The Drowned Bells");
      await press(PHONE, picker.getByRole("radio", { name: "Chosen players" }));
      await press(PHONE, picker.getByRole("checkbox", { name: "Corin", exact: true }));
      // Corin leaves while the picker is open.
      const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [w.players[1]!.email]);
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${rows[0]!.id}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, picker.getByRole("button", { name: "Share with Corin", exact: true }));
      await picker.getByText("Corin isn't a player here any more. Pick again.").waitFor();
      // The Players read again: Corin's box goes, and so does the pick, so Share sends only Players the picker shows (M4C-SOL-03).
      await picker.getByRole("checkbox", { name: "Corin", exact: true }).waitFor({ state: "detached" });
      assert.equal(await picker.getByRole("button", { name: "Share", exact: true }).isDisabled(), true, "no Player is picked now");
      await press(PHONE, picker.getByRole("checkbox", { name: "Dana", exact: true }));
      await layoutOk(page, PHONE, "picker-pick-again", { dialog: true });
      await press(PHONE, picker.getByRole("button", { name: "Share with Dana", exact: true }));
      await picker.waitFor({ state: "hidden" });
      await page.getByRole("status").filter({ hasText: "Shared with Dana." }).waitFor();
      await boxButton(page, "Shared with Dana").waitFor();
      assert.deepEqual(await stored(made.id), { audience: "chosen", readers: 1 });
    } finally {
      await done(context);
    }
  });
});

describe("sharing's protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning but the refused share's and the cut read's", () => {
    assert.ok(watched.length >= 5, "the suite watched its pages");
    assert.deepEqual(seenViolations, []);
    // Chrome logs every answer of 400 or more as a failed resource, such as the 409 of the share naming a Player who left.
    const refusedShare = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/audience\)$/;
    // One test cuts off the picker's read of the members.
    const cutRead = /^Failed to load resource: net::ERR_FAILED \(\S+\/members\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !refusedShare.test(e) && !cutRead.test(e)), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
