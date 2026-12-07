import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * **Who knows what** in the browser (docs/design/m4-audiences.md, sections
 * 5.5 and 8, Appendix C, and section 12's Flows end to end and Narrow
 * screens for commit 4). A DM opens it from the index, below Members,
 * opens Bree's list and reads what she reads now, an 80-character title
 * among them, a page shared with five chosen Players, one with a
 * 40-character display name, and one shared before the history kept, and
 * what she no longer reads, with **Share again**. **Share again** moves
 * the page to what she reads now, and its line's **Undo** moves it back.
 * The party's list says what every Player and Viewer reads. Each state is
 * checked at 320, 360 and 390 px, by taps, and at 768 and 1,280 px, for
 * sideways overflow, cut breadcrumbs and, on the phone, targets under
 * 44 px. Then, at one width each, a Player who left meets the audience
 * route's refusal, a Player and a Viewer never see the index's row nor
 * the screen at its path, and a page's line with **Undo** goes with an
 * archive and stays gone when the campaign reopens (commit 3's review,
 * OPUS-5). axe-core is not a dependency of this app, so these checks and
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

/** The layout checks, after a numbered screenshot. */
async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m4d-${name}-${size.width}`, { fullPage: true });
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
  const rows = await index.getByRole("link").allTextContents();
  const members = rows.indexOf("Members");
  assert.ok(members >= 0, "the index lists Members");
  assert.deepEqual(rows.slice(members, members + 4), ["Members", "Who knows what", "Settings", "Trash"]);
  await press(size, index.getByRole("link", { name: "Who knows what", exact: true }));
  await page.getByRole("heading", { level: 1, name: "Who knows what" }).waitFor();
}

function region(page: Page, name: "Reads now" | "No longer reads"): Locator {
  return page.getByRole("region", { name, exact: true });
}

/** The lines of a region's entries, each its title, then its line, as Appendix C writes them, the day put as `<day>`. */
async function lines(page: Page, name: "Reads now" | "No longer reads"): Promise<string[]> {
  const items = region(page, name).getByRole("listitem");
  const out: string[] = [];
  for (const item of await items.all()) {
    const title = (await item.getByRole("link").locator("span").nth(1).textContent()) ?? "";
    const line = (await item.locator(":scope > div > span").textContent()) ?? "";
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

        // Share again: the Ledger moves to what she reads now, and the line offers Undo, which moves it back.
        await press(size, page.getByRole("button", { name: "Share again: Ledger", exact: true }));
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

describe("Who knows what, refused and gated", () => {
  test("a Player who left meets the audience route's refusal at Share again, and leaves the members", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 1);
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Corin · Player", exact: true }));
      await page.getByRole("button", { name: "Share again: Ledger", exact: true }).waitFor();
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[1]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, page.getByRole("button", { name: "Share again: Ledger", exact: true }));
      await page.getByText("Corin isn't a player here any more. Pick again.").waitFor();
      assert.deepEqual(await stored(p.ledger.id), { audience: "dms", readers: 0 });
      await layoutOk(page, PHONE, "who-knows-what-left");
      // The members were read again, so going back no longer offers Corin.
      await press(PHONE, page.getByRole("button", { name: "Back to Who knows what", exact: true }));
      await page.getByRole("button", { name: "Bree · Player", exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Corin · Player", exact: true }).count(), 0);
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
      const chip = page.getByRole("button", { name: "Who sees this page: Only you", exact: true });
      await chip.click();
      const picker = page.getByRole("dialog", { name: "Who sees Ledger" });
      await picker.getByRole("radio", { name: /^The party/ }).click();
      await picker.getByRole("button", { name: "Share", exact: true }).click();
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
    // Chrome logs every answer of 400 or more as a failed resource, such as the 409 of the share naming a Player who left.
    const refusedShare = /^Failed to load resource: the server responded with a status of 409 \(Conflict\) \(\S+\/audience\)$/;
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !refusedShare.test(e)), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
