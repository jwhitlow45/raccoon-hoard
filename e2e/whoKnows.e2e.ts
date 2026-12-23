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
 * route's refusal, **Share again** built on a list another DM or a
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
  test("a Player who left meets the audience route's refusal at Share again, and their list closes to the members read again", async () => {
    const w = await campaignWithCast();
    const p = await seedPages(w, 1);
    const { context, page } = await open(PHONE, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await press(PHONE, page.getByRole("button", { name: "Corin · Player", exact: true }));
      await page.getByRole("button", { name: "Share again: Ledger", exact: true }).waitFor();
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[1]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await press(PHONE, page.getByRole("button", { name: "Share again: Ledger", exact: true }));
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
      await page.getByRole("button", { name: "Share again: Ledger", exact: true }).click();
      // Bree leaves, so the held share will be refused naming her.
      const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${p.ids[0]!}`);
      assert.equal(removed.status, 204, await removed.clone().text());
      await page.getByRole("button", { name: "Back to Who knows what", exact: true }).click();
      await page.getByRole("button", { name: "Corin · Player", exact: true }).click();
      await page.getByRole("heading", { level: 2, name: "Corin" }).waitFor();
      await page.getByRole("button", { name: "Share again: Corin's Map", exact: true }).click();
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
   * A page Bree no longer reads, shared with Corin, and with Dana when Dana
   * is named. The list is read, then the page changes as `change` does,
   * and **Share again** for Bree is refused as built on a stale read
   * (D-261207-7). The list reads again, and the next **Share again** builds
   * on the page as it is now.
   */
  async function staleShare(change: (w: Awaited<ReturnType<typeof campaignWithCast>>, ids: string[], pageId: string) => Promise<void>, withDana: boolean, expected: { readers: number; title: string }) {
    const w = await campaignWithCast();
    const ids = await Promise.all(w.players.map(accountId));
    const made = await newPage(w.dm, w.id, "lore", expected.title);
    const others = withDana ? [ids[1]!, ids[2]!] : [ids[1]!];
    await share(w.dm, w.id, made.id, { audience: "chosen", readers: [ids[0]!, ...others] });
    await share(w.dm, w.id, made.id, { audience: "chosen", readers: others });
    const { context, page } = await open(LAPTOP, `/c/${w.id}/who-knows-what`, w.dm);
    try {
      await page.getByRole("button", { name: "Bree · Player", exact: true }).click();
      const again = page.getByRole("button", { name: `Share again: ${expected.title}`, exact: true });
      await again.waitFor();
      await change(w, ids, made.id);
      await again.click();
      await page.getByText(`Who sees ${expected.title} changed since this list was read. Check it, then share it again.`, { exact: true }).waitFor();
      // Nothing was shared with Corin again, and the list read again offers the page as it is now.
      assert.deepEqual(await stored(made.id), withDana ? { audience: "chosen", readers: 1 } : { audience: "dms", readers: 0 });
      await again.click();
      await page.getByRole("status").filter({ hasText: "Shared with Bree." }).getByRole("button", { name: "Undo" }).waitFor();
      await region(page, "Reads now").getByRole("link", { name: new RegExp(`^${expected.title}`) }).waitFor();
      assert.deepEqual(await stored(made.id), { audience: "chosen", readers: expected.readers });
      const { rows } = await db.query<{ readers: string[] }>("select readers from pages where id = $1", [made.id]);
      assert.ok(!rows[0]!.readers.includes(ids[1]!), "Corin is not shared with again");
    } finally {
      await done(context);
    }
  }

  test("another DM hides a page from Corin after the list was read: Share again for Bree is refused, the list reads again, and the next leaves Corin out", async () => {
    await staleShare(
      async (w, _ids, pageId) => {
        await share(w.dm, w.id, pageId, { audience: "dms" });
      },
      false,
      { readers: 1, title: "Hidden Ledger" },
    );
  });

  test("Corin leaves after the list was read: Share again for Bree is refused, and the next keeps Dana and leaves Corin out", async () => {
    await staleShare(
      async (w, ids) => {
        const removed = await api(w.dm, "DELETE", `/api/campaigns/${w.id}/members/${ids[1]!}`);
        assert.equal(removed.status, 204, await removed.clone().text());
      },
      true,
      { readers: 2, title: "Left Ledger" },
    );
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
      await press(PHONE, more);
      await entries.nth(199).waitFor();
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
