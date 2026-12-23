import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkCrumbs, checkOverlaps, checkSideways, checkTargets } from "./layout.ts";

/**
 * Sharing a page in the browser (docs/design/m4-audiences.md, sections
 * 5.2, 5.3, 5.5 and 8, Appendix C, and section 12's Flows end to end and
 * Narrow screens for commit 3). A DM opens the audience picker from the
 * chip under an 80-character title, shares the page with the party, then
 * hides it from all but five chosen Players, one with a 40-character
 * display name. Bree, one of them, reads it read only: no editor bar, no
 * page actions, the chip in words that name no one else. The DM hides it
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
  return { id: campaign.id, ...c };
}

function chipButton(page: Page, words: string): Locator {
  return page.getByRole("button", { name: `Who sees this page: ${words}`, exact: true });
}

async function openPicker(page: Page, size: Size, words: string, title: string): Promise<Locator> {
  await press(size, chipButton(page, words));
  const dialog = page.getByRole("dialog", { name: `Who sees ${title}` });
  await dialog.waitFor();
  return dialog;
}

const remember = "You can hide it again, but anyone who read it will remember.";
const mayRemember = "Anyone who already read it may remember it.";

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
        await chipButton(page, "Only you").waitFor();
        await layoutOk(page, size, "chip");

        // The party: a widening, with its line, then the line by the chip with Undo.
        let picker = await openPicker(page, size, "Only you", title);
        await press(size, picker.getByRole("radio", { name: /^The party/ }));
        await picker.getByText(`The party sees it the next time each player opens a page or comes back to the app. ${remember}`).waitFor();
        await layoutOk(page, size, "picker-party", { dialog: true });
        await press(size, picker.getByRole("button", { name: "Share", exact: true }));
        await picker.waitFor({ state: "hidden" });
        const notice = page.getByRole("status").filter({ hasText: "Shared with the party." });
        await notice.getByRole("button", { name: "Undo" }).waitFor();
        await chipButton(page, "The party sees this page").waitFor();
        assert.deepEqual(await stored(made.id), { audience: "party", readers: 0 });
        await layoutOk(page, size, "shared-party");

        // Five chosen Players from the party: a narrowing, so the step asks and the action is Hide again.
        picker = await openPicker(page, size, "The party sees this page", title);
        await press(size, picker.getByRole("radio", { name: "Chosen players" }));
        for (const name of PLAYER_NAMES) await press(size, picker.getByRole("checkbox", { name, exact: true }));
        await picker.getByText(`Hide ${title} from everyone but 5 players? ${mayRemember}`).waitFor();
        await layoutOk(page, size, "picker-chosen", { dialog: true });
        await press(size, picker.getByRole("button", { name: "Hide again", exact: true }));
        await picker.waitFor({ state: "hidden" });
        await page.getByRole("status").filter({ hasText: "Hidden from everyone but 5 players." }).waitFor();
        await chipButton(page, "Shared with 5 players").waitFor();
        assert.deepEqual(await stored(made.id), { audience: "chosen", readers: 5 });

        // Bree reads it read only, and the chip names no one but her.
        const bree = await open(size, `/c/${w.id}/pages/${made.id}`, w.players[0]!);
        try {
          await bree.page.getByRole("heading", { level: 1, name: title }).waitFor();
          await bree.page.getByText("Shared with you", { exact: true }).first().waitFor();
          await bree.page.getByText("The DM shared this page with you.", { exact: true }).waitFor();
          assert.equal(await bree.page.getByRole("textbox", { name: "Title" }).count(), 0, "no title field");
          assert.equal(await bree.page.getByRole("button", { name: "Page actions" }).count(), 0, "no page actions");
          assert.equal(await bree.page.getByRole("toolbar", { name: "Formatting" }).count(), 0, "no formatting bar");
          assert.equal(await bree.page.getByText(/any text to edit it/).count(), 0, "no hint to edit");
          assert.equal(await bree.page.getByRole("button", { name: /^Who sees this page/ }).count(), 0, "the chip is words");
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
        await press(size, picker.getByRole("button", { name: "Hide again", exact: true }));
        await picker.waitFor({ state: "hidden" });
        const hidden = page.getByRole("status").filter({ hasText: "Hidden from Bree." });
        await layoutOk(page, size, "hidden-undo");
        await press(size, hidden.getByRole("button", { name: "Undo" }));
        await page.getByRole("status").filter({ hasText: `${title} is back as it was.` }).waitFor();
        await chipButton(page, "Shared with 5 players").waitFor();
        assert.deepEqual(await stored(made.id), { audience: "chosen", readers: 5 });

        // The history in the panel, newest first.
        const history = page.getByRole("complementary", { name: "Properties" }).getByRole("list", { name: "History" });
        await history.getByRole("listitem").first().filter({ hasText: /^Shared with Bree · / }).waitFor();
        const lines = await history.getByRole("listitem").allTextContents();
        assert.equal(lines.length, 4);
        assert.match(lines[0]!, /^Shared with Bree · [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [ap]m · Ash$/);
        assert.match(lines[1]!, /^Hidden from Bree · .* · Ash · Bree may remember$/);
        assert.match(lines[2]!, /^Hidden from everyone but 5 players · .* · Ash · everyone but 5 players may remember$/);
        assert.match(lines[3]!, /^Shared with the party · .* · Ash$/);
        await history.scrollIntoViewIfNeeded();
        await layoutOk(page, size, "history");
      } finally {
        await done(context);
      }
    });

    test(`a Viewer reads a party page read only, with the chip in words, at ${size.width} px`, async () => {
      const w = await campaignWithCast();
      const made = await newPage(w.dm, w.id, "place", longTitle(`The Docks ${size.width}`));
      const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" });
      assert.equal(res.status, 200, await res.clone().text());
      const { context, page } = await open(size, `/c/${w.id}/pages/${made.id}`, w.viewer);
      try {
        await page.getByRole("heading", { level: 1, name: made.title }).waitFor();
        await page.getByText("The party sees this page", { exact: true }).first().waitFor();
        await page.getByText("Every player in this campaign sees this page.", { exact: true }).waitFor();
        assert.equal(await page.getByRole("button", { name: "Page actions" }).count(), 0);
        assert.equal(await page.getByRole("toolbar", { name: "Formatting" }).count(), 0);
        assert.equal(await page.getByRole("button", { name: /^Who sees this page/ }).count(), 0);
        // A Viewer writes no page, so an empty Linked from says nothing of typing @ (OPUS-4).
        await page.getByRole("complementary", { name: "Properties" }).getByText("No page links here yet.", { exact: true }).waitFor();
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

describe("sharing's review fixes", () => {
  test("a DM of an archived campaign reads a page's history in the panel, with the chip as words and no hint to link the page", async () => {
    const w = await campaignWithCast();
    const made = await newPage(w.dm, w.id, "lore", "Ledger");
    const res = await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" });
    assert.equal(res.status, 200, await res.clone().text());
    await db.query("update campaigns set archived_at = now() where id = $1", [w.id]);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
    try {
      await page.getByRole("heading", { level: 1, name: "Ledger" }).waitFor();
      // History reads for any DM, and the picker only for one who writes the page (M4C-SOL-02, OPUS-1).
      const panel = page.getByRole("complementary", { name: "Properties" });
      const history = panel.getByRole("list", { name: "History" });
      await history.getByRole("listitem").first().waitFor();
      assert.deepEqual((await history.getByRole("listitem").allTextContents()).map((line) => line.replace(/ · .* · /, " · ")), ["Shared with the party · Ash"]);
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
      await press(PHONE, picker.getByRole("button", { name: "Share", exact: true }));
      await picker.getByText("Corin isn't a player here any more. Pick again.").waitFor();
      // The Players read again: Corin's box goes, and so does the pick, so Share sends only Players the picker shows (M4C-SOL-03).
      await picker.getByRole("checkbox", { name: "Corin", exact: true }).waitFor({ state: "detached" });
      assert.equal(await picker.getByRole("button", { name: "Share", exact: true }).isDisabled(), true, "no Player is picked now");
      await press(PHONE, picker.getByRole("checkbox", { name: "Dana", exact: true }));
      await layoutOk(page, PHONE, "picker-pick-again", { dialog: true });
      await press(PHONE, picker.getByRole("button", { name: "Share", exact: true }));
      await picker.waitFor({ state: "hidden" });
      await page.getByRole("status").filter({ hasText: "Shared with Dana." }).waitFor();
      await chipButton(page, "Shared with Dana").waitFor();
      assert.deepEqual(await stored(made.id), { audience: "chosen", readers: 1 });
    } finally {
      await done(context);
    }
  });
});

describe("sharing's protections", () => {
  test("no page met a Content Security Policy violation, and none logged an error or a warning but the refused share's", () => {
    assert.ok(watched.length >= 5, "the suite watched its pages");
    assert.deepEqual(seenViolations, []);
    // Chrome logs every answer of 400 or more as a failed resource, such as the 409 of the share naming a Player who left.
    const refusedShare = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/audience\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !refusedShare.test(e)), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
