import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Route } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { asShown } from "../server/fixtures/asShown.ts";
import { REVEAL_WORDS } from "../client/lib/revealWords.ts";
import { valueWords } from "../client/lib/valueWords.ts";
import { clearLoopbackLimits, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, aliasOf, detailsOf, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, draws, E2E_PORT, holdClock, launchChrome, pastDoubleTap, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Aliases, values only the DMs see and names in text in the browser
 * (docs/design/m4-audiences.md, sections 5.10, 5.11 and 8, Appendix C, and
 * section 12's Flows end to end and Narrow screens rows for milestone 4c's
 * commit 3). A DM gives a person an alias with **Use an alias**, whose
 * field saves by itself, and a Status and a Location only they see with each field's **Only
 * you see**, while keeping the real name and its Status in their own view.
 * A Player reads the alias in the page and in a mention of it, and the party's
 * Status, and never the real name. The box under the title opens the name's
 * field again, and **Remove alias** there, after its step, gives every
 * reader the real name back. An alias with no room to change the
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

/** The line over a page's text when the editor's code could not load (client/pages/PageView.tsx). */
const EDITOR_FAILED = "The editor couldn't load, so this page shows read only. Reload to edit it.";

/**
 * Reloads `tab` with the editor's code refused, and waits for the line
 * that says so. The body drawn while the editor loads goes once its load
 * fails, for the one under that line, so a copy or a drag that found a
 * name in the first would run on an element no longer in the page.
 */
async function withoutEditor(tab: { context: BrowserContext; page: Page }): Promise<void> {
  await tab.context.route("**/assets/PageEditor-*.js", (route) => route.abort());
  await tab.page.reload();
  await tab.page.getByText(EDITOR_FAILED).waitFor();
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

const addOnlyYou = (panel: Locator, field: string) => panel.getByRole("button", { name: `Add ${field} only you see`, exact: true });
/** The box under the title that says which name players see. */
const aliasBox = (page: Page, alias: string) => page.getByRole("button", { name: valueWords.forPlayers(alias), exact: true });
/** The name of what has the focus, as its label gives it. */
const focusedName = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label") ?? null);
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Page text" });

async function editorReady(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
}

async function status(page: Page): Promise<string> {
  return ((await page.getByRole("status", { name: "Autosave" }).textContent()) ?? "").trim();
}

/** What a DM's own screen reads of a page. */
async function readBy(account: TestAccount, campaignId: string, pageId: string): Promise<PageAnswer> {
  const res = await api(account, "GET", `/api/campaigns/${campaignId}/pages/${pageId}`);
  await ok(res.clone());
  return ((await res.json()) as { page: PageAnswer }).page;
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
  for (const size of [SIZES[0]!, PHONE, LAPTOP]) {
    test(`under an alias the page says in how many places its text says the real name, and Show rings them all, goes to the next at each press and changes none, at ${size.width} px (D-261225-20)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Ash" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const maren = await newPage(dm, campaign.id, "person", "Maren Vosk");
      const at = `/api/campaigns/${campaign.id}/pages/${maren.id}`;
      const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
      const [own, given] = [randomUUID(), randomUUID()];
      const secret = (id: string, text: string) => ({ type: "secret", attrs: { id }, content: [p(text)] });
      const barrels = Array.from({ length: 30 }, (_, i) => p(`Barrel ${i + 1} stands by the old crane, with its mark on the lid.`));
      const doc = { type: "doc", content: [p("Maren runs the docks."), secret(own, "Maren is a spy."), ...barrels, secret(given, "Bree owes Maren Vosk."), p("Ask for Vosk at dawn.")] };
      await ok(await api(dm, "POST", `${at}/body`, { baseRev: 0, saveId: randomUUID(), doc, newLinks: {} }));
      await ok(await api(dm, "POST", `${at}/audience`, { audience: "party", item: { kind: "secret", id: given } }));
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${maren.id}`, dm);
      try {
        await editorReady(page);
        const panel = await detailsOf(page, (line) => press(size, line));
        await press(size, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
        const says = (within: Locator, words: string) => within.getByText(words, { exact: true }).waitFor();
        await says(panel, valueWords.aliasLine("Maren Vosk", 0));
        const parts = (places: number) => valueWords.textSays(null, "Maren Vosk", places);
        await says(panel, parts(3));
        const text = await editorOf(page).innerText();
        const show = panel.getByRole("button", { name: /^Show (next )?Maren Vosk in the text$/ });
        const words = async () => (await show.innerText()).trim();
        const rings = editorOf(page).locator(".hoard-name-shown");
        const ring = editorOf(page).locator(".hoard-name-here");
        const line = () => ring.evaluate((el) => (el as unknown as { closest(s: string): { textContent: string } }).closest("p").textContent);
        const inView = async () => {
          const box = (await ring.boundingBox())!;
          assert.ok(box.y >= 0 && box.y + box.height <= size.height, `in view: ${JSON.stringify(box)}`);
        };
        await holdClock(page);
        await show.scrollIntoViewIfNeeded();
        const box = (await show.boundingBox())!;
        assert.equal(await words(), valueWords.show);
        // The sentence and its button in the panel, and how tall that is, since the page scrolls to the place.
        const stand = async () => {
          const at = (await panel.boundingBox())!;
          const parted = await Promise.all([panel.getByText(parts(3), { exact: true }), show].map(async (el) => (await el.boundingBox())!));
          return [at.height, ...parted.flatMap((b) => [b.x - at.x, b.y - at.y, b.width, b.height])].map((n) => Math.round(n * 10) / 10);
        };
        const stood = await stand();
        const spot = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const pressSpot = () => (size.phone ? page.touchscreen.tap(spot.x, spot.y) : page.mouse.click(spot.x, spot.y));
        await pressSpot();
        assert.equal(await line(), "Maren runs the docks.");
        await inView();
        assert.deepEqual(await rings.allTextContents(), ["Maren", "Maren Vosk", "Vosk"], "every place is ringed, so reading on finds them, and a secret only the DMs read may say the name");
        await says(panel, "Place 1 of 3.");
        assert.equal(await words(), valueWords.showNext);
        assert.deepEqual(await stand(), stood, "the place had its room from the start, so nothing moves (WORDS-FABLE-15)");
        const [place, pressed] = [(await panel.getByText("Place 1 of 3.", { exact: true }).boundingBox())!, (await show.boundingBox())!];
        assert.ok(place.y > pressed.y && place.y + place.height < pressed.y + pressed.height, "on the button's line");
        // On a phone the second tap of a double tap lands in the text that came up there. A laptop's button stands still beside the text.
        if (size.phone) await pressSpot();
        await sleep(200);
        assert.equal(await line(), "Maren runs the docks.");
        assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { closest(s: string): unknown } | null } }).document.activeElement?.closest(".hoard-editor") ?? null), null);
        for (const next of ["Bree owes Maren Vosk.", "Ask for Vosk at dawn.", "Maren runs the docks."]) {
          await pastDoubleTap(page);
          await press(size, show);
          assert.equal(await line(), next);
          await inView();
        }
        await panel.getByText("Place 1 of 3: Maren runs the docks.", { exact: true }).waitFor({ state: "attached" });
        assert.equal(await editorOf(page).innerText(), text);
        await pastDoubleTap(page);
        await shots.take(page, `alias-name-in-text-${size.width}`);
        assert.deepEqual(await checkSideways(page), []);
        if (size.phone) assert.deepEqual(await checkTargets(page), []);

        // The word is the DM's to change, and the line counts on while they write. The text stays where it is, though the line gets shorter.
        const change = async (word: string) => {
          await ring.dblclick();
          // On the page and not in the window, since Chrome scrolls along with what moved and an iPhone doesn't.
          const top = async () => (await editorOf(page).boundingBox())!.y + (await page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY));
          const was = await top();
          await page.keyboard.type(word);
          return async () => assert.equal(await top(), was, "the text under the line stays");
        };
        await page.clock.resume();
        const stays = await change("She");
        await says(panel, parts(2));
        await stays();
        assert.deepEqual([await ring.count(), await rings.allTextContents()], [0, ["Maren Vosk", "Vosk"]], "its ring goes with the change, and the others stay");
        assert.equal(await words(), valueWords.showNext);
        // Once every place says the whole name the line is shorter, and on a small phone it needs a row less.
        while ((await ring.count()) === 0 || (await line()) !== "Ask for Vosk at dawn.") {
          await press(size, show);
          await sleep(600);
        }
        const keeps = await change("her");
        await says(panel, valueWords.textSays("Maren Vosk", "Maren Vosk", 1));
        await keeps();
        // The word comes back with its ring, which Show next goes on from.
        await page.keyboard.press("ControlOrMeta+z");
        await says(panel, parts(2));
        await says(panel, "Place 2 of 2.");
        const field = panel.getByLabel(valueWords.aliasLabel);
        await field.fill("Captain Vosk");
        await field.press("Enter");
        await says(panel, valueWords.textSays("Maren Vosk", "Maren Vosk", 1));
        await waitFor("the text saved", async () => (await status(page)).startsWith("Saved") || null);

        // The card of a page that has an alias says the same.
        await page.reload();
        await editorReady(page);
        const card = await aliasOf(page, (it) => press(size, it));
        await says(card, valueWords.textSays("Maren Vosk", "Maren Vosk", 1));
        await press(size, card.getByRole("button", { name: valueWords.showInText("Maren Vosk"), exact: true }));
        assert.equal(await line(), "Bree owes Maren Vosk.");
        await inView();
        await sleep(600);
        // Its first word, chosen by a double tap, is what gives the name away.
        const gone = await change("Captain");
        await waitFor("the line gone", async () => (await card.getByText(/^The alias doesn't change the text/).count()) === 0 || null);
        await gone();
        assert.equal(await card.getByRole("button", { name: /^Show / }).count(), 0);
      } finally {
        await done(context);
      }
    });
  }

  for (const size of [PHONE, LAPTOP])
    test(`the place Show went to has its room on the button's line from the start, under the sentence and beside it, so no press moves either, at ${size.width} px (WORDS-FABLE-15)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Ash" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const maren = await newPage(dm, campaign.id, "person", "Maren Vosk");
      const at = `/api/campaigns/${campaign.id}/pages/${maren.id}`;
      const doc = { type: "doc", content: ["Maren Vosk runs the docks.", "Ask for Maren Vosk at dawn."].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) };
      await ok(await api(dm, "POST", `${at}/body`, { baseRev: 0, saveId: randomUUID(), doc, newLinks: {} }));
      await ok(await api(dm, "POST", `${at}/properties`, { alias: "Captain Vosk" }));
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${maren.id}`, dm);
      try {
        await editorReady(page);
        const card = await aliasOf(page, (it) => press(size, it));
        const sentence = card.getByText(valueWords.textSays("Maren Vosk", "Maren Vosk", 2), { exact: true });
        const show = card.getByRole("button", { name: /^Show (next )?Maren Vosk in the text$/ });
        const stand = async () => {
          const [on, ...parts] = await Promise.all([card, sentence, show].map(async (el) => (await el.boundingBox())!));
          return [on!.height, ...parts.flatMap((b) => [b.x - on!.x, b.y - on!.y, b.width, b.height])].map((n) => Math.round(n * 10) / 10);
        };
        const stood = await stand();
        assert.equal(stood[2]! + stood[4]! > stood[6]!, !size.phone, `beside the sentence on a wide window alone: ${stood}`);
        for (const place of [1, 2]) {
          await press(size, show);
          const words = card.getByText(valueWords.shownPlace(place, 2).replaceAll("\u00a0", " "), { exact: true });
          await words.waitFor();
          assert.deepEqual(await stand(), stood);
          const [said, button] = [(await words.boundingBox())!, (await show.boundingBox())!];
          assert.ok(said.y > button.y && said.y + said.height < button.y + button.height, "on the button's line");
        }
      } finally {
        await done(context);
      }
    });

  for (const size of SIZES)
    test(`the second Add of every field starts at one place in Details, and a name too long to stand beside it has it below, at ${size.width} px (WORDS-FABLE-8)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Ash" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, (await signedUpAccount(server, { displayName: "Rowan" })).email, "dm");
      const corin = await newPage(dm, campaign.id, "character", "Corin");
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${corin.id}`, dm);
      try {
        const panel = await detailsOf(page, (line) => press(size, line));
        const at = async (name: string) => (await panel.getByRole("button", { name, exact: true }).boundingBox())!;
        const beside: number[] = [];
        for (const field of ["Status", "Class and level", "Played by", "Location", "Factions"]) {
          const [first, second] = [await at(`Add ${field}`), await at(`Add ${field === "Played by" ? "Player's name" : field} only the DMs see`)];
          if (Math.abs(first.y - second.y) < 1) beside.push(second.x);
          else assert.ok(second.y >= first.y + first.height && second.x > first.x, `${field}: below its name`);
        }
        assert.ok(beside.length >= 3, `most stand beside: ${beside}`);
        assert.ok(Math.max(...beside) - Math.min(...beside) < 0.1, `one place: ${beside}`);
        await layoutOk(page, size, "details-two-adds");
      } finally {
        await done(context);
      }
    });

  test("the line about the text counts as the typing pauses, and goes without a word once its last place does, as a secret is hidden again, an alias holds the name or the page is renamed, and what stands under it stays (WORDS-OPUS-1)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Ash" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const maren = await newPage(dm, campaign.id, "person", "Maren");
    const at = `/api/campaigns/${campaign.id}/pages/${maren.id}`;
    const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    const spy = randomUUID();
    const share = async (audience: "party" | "dms") => ok(await api(dm, "POST", `${at}/audience`, { audience, item: { kind: "secret", id: spy } }));
    await ok(await api(dm, "POST", `${at}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [p("She runs the docks."), { type: "secret", attrs: { id: spy }, content: [p("Maren is a spy.")] }] }, newLinks: {} }));
    await share("party");
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${maren.id}`, dm);
    try {
      await editorReady(page);
      const shownAgain = () => page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      const panel = await detailsOf(page, (line) => press(LAPTOP, line));
      await press(LAPTOP, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
      const says = panel.getByText(valueWords.textSays("Maren", "Maren", 1), { exact: true });
      const under = page.getByText("Linked from", { exact: true }).first();
      await says.waitFor();
      const top = (await under.boundingBox())!.y;

      // The whole text is looked through, so not at every key (WORDS-05).
      await press(LAPTOP, editorOf(page).getByText("She runs the docks."));
      await page.keyboard.press("End");
      await holdClock(page);
      await page.keyboard.type(" Maren");
      await draws(page);
      assert.equal(await says.count(), 1, "still the first count");
      await page.clock.runFor(400);
      await panel.getByText(valueWords.textSays("Maren", "Maren", 2), { exact: true }).waitFor();
      await page.clock.resume();
      for (let i = 0; i < 6; i++) await page.keyboard.press("Backspace");
      await says.waitFor();
      await waitFor("the text saved", async () => (await status(page)).startsWith("Saved") || null);

      const gone = async (why: string, stays = true) => {
        await waitFor(`the line gone: ${why}`, async () => (await says.count()) === 0 || null);
        assert.equal(await panel.getByText(/no longer|says/).count(), 0, why);
        assert.equal(await panel.getByRole("button", { name: /^Show / }).count(), 0, why);
        if (stays) assert.equal((await under.boundingBox())!.y, top, `${why}: nothing moves`);
      };

      await share("dms");
      await shownAgain();
      await gone("a secret hidden again");
      await share("party");
      await shownAgain();
      await says.waitFor();

      const field = panel.getByLabel(valueWords.aliasLabel);
      await field.fill("Captain Maren");
      await field.press("Enter");
      await gone("an alias that holds the name");
      await field.fill("The Harbormaster");
      await field.press("Enter");
      await says.waitFor();

      await ok(await api(dm, "POST", `${at}/properties`, { title: "Bob", sawAlias: true }));
      await shownAgain();
      // The words over the line hold the new title, so what stands under them can move for those.
      await gone("a page renamed", false);
    } finally {
      await done(context);
    }
  });

  for (const size of SIZES) {
    test(`a DM gives a person an alias and a Status only they see, Bree reads the alias and the party's Status, and Remove alias gives the real name back, at ${size.width} px`, async () => {
      const w = await world(size);
      const real = w.mira.title;
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = await detailsOf(dm.page);
        await press(size, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
        const field = panel.getByLabel(valueWords.aliasLabel);
        // What a name here does stands under the field before one is typed. The Docks links to her, so it says that page changes too, with the count the server read (B3-FABLE-7).
        await panel.getByText(valueWords.aliasLine(real, 1), { exact: true }).waitFor();
        // A field left empty sets nothing and stays.
        await field.press("Enter");
        assert.equal(await field.getAttribute("aria-invalid"), null);
        // A name that can't be used says why and stays to fix.
        await field.fill("x".repeat(81));
        await field.press("Enter");
        await panel.getByText("Use at most 80 characters.", { exact: true }).waitFor();
        assert.equal(await field.getAttribute("aria-invalid"), "true");
        assert.deepEqual(await storedParts(w.mira.id), []);
        await field.fill(ALIAS);
        await layoutOk(dm.page, size, "alias-add");
        await field.press("Enter");
        await aliasBox(dm.page, ALIAS).waitFor();
        assert.equal(await field.inputValue(), ALIAS, "the field stays until the page is opened again");
        assert.equal(await dm.page.getByRole("textbox", { name: "Title" }).inputValue(), real, "the DM edits the real name");
        assert.deepEqual(await storedParts(w.mira.id), ["title"]);
        await layoutOk(dm.page, size, "alias-set");

        // The Status only the DMs see, under the party's.
        await press(size, addOnlyYou(panel, "Status"));
        await panel.getByLabel("Status, only you").selectOption("dead");
        await panel.getByRole("button", { name: "Who sees Status: Only you", exact: true }).waitFor();
        await waitFor("the Status stored", async () => (await storedParts(w.mira.id)).includes("status") || null);
        await layoutOk(dm.page, size, "only-you-status");

        // The list says in words that this Status is only the DMs', and who sees a page that isn't the party's.
        await newPage(w.dm, w.id, "person", "Old Pym");
        await dm.page.goto(`${server.origin}/c/${w.id}/people`);
        const row = (name: string) => dm.page.getByRole("main").getByRole("link", { name });
        await row(real).getByText(/^Dead, only you see it$/).waitFor();
        assert.equal(await row(real).getByText("The party sees this page").count(), 0, "most pages are the party's, so its row says nothing of it");
        await row("Old Pym").getByText("Only you", { exact: true }).waitFor();
        await layoutOk(dm.page, size, "list-only-you");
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
        await bree.page.goto(`${server.origin}/c/${w.id}/people`);
        const row = bree.page.getByRole("main").getByRole("link", { name: ALIAS });
        await row.waitFor();
        assert.doesNotMatch((await row.textContent()) ?? "", /dead|only you/i);
        await bree.page.goto(`${server.origin}/c/${w.id}/pages/${w.mira.id}`);
        await bree.page.getByRole("heading", { level: 1, name: ALIAS }).waitFor();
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
        // The box under the title opens the name's field, and what is typed there saves as the field is left.
        await press(size, aliasBox(again.page, ALIAS));
        const card = again.page.getByRole("group", { name: valueWords.alias, exact: true });
        const field = card.getByLabel(valueWords.aliasLabel);
        assert.equal(await field.inputValue(), ALIAS);
        await field.fill("");
        await field.blur();
        await card.getByText(valueWords.aliasMissing, { exact: true }).waitFor();
        await field.fill("The Keeper");
        // Shut with the field still in use, the card saves it first.
        await press(size, aliasBox(again.page, ALIAS));
        await aliasBox(again.page, "The Keeper").waitFor();
        assert.equal(await card.count(), 0);
        await press(size, aliasBox(again.page, "The Keeper"));
        await card.getByText(real, { exact: true }).waitFor();
        await card.getByRole("button", { name: "Who sees the real name: Only you", exact: true }).waitFor();
        await layoutOk(again.page, size, "alias-card");
        await press(size, card.getByRole("button", { name: valueWords.removeAlias, exact: true }));
        const step = card.getByRole("group", { name: valueWords.removeStep(real) });
        await step.getByText(valueWords.removeStep(real), { exact: true }).waitFor();
        await layoutOk(again.page, size, "remove-alias-step");
        await press(size, step.getByRole("button", { name: valueWords.removeAlias, exact: true }));
        await aliasBox(again.page, "The Keeper").waitFor({ state: "detached" });
        assert.equal(await card.count(), 0);
        assert.equal(await focusedName(again.page), "Who sees this page: The party sees this page");
        assert.deepEqual(await storedParts(w.mira.id), ["status"]);
        await (await detailsOf(again.page)).getByRole("button", { name: valueWords.useAnAlias, exact: true }).waitFor();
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
        const panel = await detailsOf(dm.page);
        await press(size, addOnlyYou(panel, "Location"));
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
        await bree.page.locator("main").first().getByRole("link", { name: "The Docks" }).first().waitFor();
        assert.ok(!((await bree.page.locator("main").first().textContent()) ?? "").includes(salt.title), "Bree reads the party's Location alone");
      } finally {
        await done(bree.context);
      }
      const again = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = await detailsOf(again.page);
        await press(size, panel.getByRole("button", { name: "Change Location, only you", exact: true }));
        await press(size, panel.getByRole("button", { name: "None, which empties Location, only you", exact: true }));
        await addOnlyYou(panel, "Location").waitFor();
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
      await db.query("update pages set body = replace(body::text, $2, 'Mira')::jsonb, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [w.docks.id, w.mira.title]);
      // The DMs' budget full, as the owner records it, so the labels the alias would grow have no room.
      await db.query("update page_bytes set bytes = 68719476736 where campaign_id = $1 and owner_id is null", [w.id]);
      const dm = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const panel = await detailsOf(dm.page);
        await press(size, panel.getByRole("button", { name: valueWords.useAnAlias, exact: true }));
        await panel.getByLabel(valueWords.aliasLabel).fill(ALIAS);
        await panel.getByLabel(valueWords.aliasLabel).press("Enter");
        await panel.getByRole("status").filter({ hasText: valueWords.noRoomForLinks(w.mira.title) }).waitFor();
        assert.equal(await panel.getByLabel(valueWords.aliasLabel).inputValue(), ALIAS, "the name stays to send again");
        assert.deepEqual(await storedParts(w.mira.id), []);
        assert.equal(await dm.page.getByRole("button", { name: valueWords.forPlayers(ALIAS), exact: true }).count(), 0);
        await layoutOk(dm.page, size, "alias-no-room");
        if (size.width < 1024) {
          // The line that keeps the fields out of sight says why one was not saved, which is still there once it opens again.
          const line = dm.page.getByRole("region", { name: "Details", exact: true }).getByRole("button", { name: /^Details/ });
          await press(size, line);
          await line.getByText(valueWords.noRoomForLinks(w.mira.title), { exact: true }).waitFor();
          assert.equal(await (await detailsOf(dm.page)).getByLabel(valueWords.aliasLabel).inputValue(), ALIAS);
        }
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
      await db.query("update pages set body = $2, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [notes.id, JSON.stringify(body)]);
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

/** Whether a text says Dead, the Status only the DMs read. The random IDs in it are left out, since one can hold the same four letters. */
const saysDead = (text: string): boolean => /dead/i.test(text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, " "));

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
  assert.ok(!read.includes(real) && !saysDead(read), `Bree reads ${read}`);
  const stored = await storedText(pageId);
  assert.ok(!stored.includes(real) && !saysDead(stored), `the page stores ${stored}`);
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
      const panel = await detailsOf(page);
      // The controls come once the page's store is made, so give them a moment to show before finding none.
      await sleep(500);
      for (const name of [valueWords.useAnAlias, /only you see$/]) assert.equal(await panel.getByRole("button", { name, exact: true }).count(), 0, String(name));
      assert.equal(await page.getByRole("button", { name: /^For players: / }).count(), 0);
    };
    const dm = await open(LAPTOP, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
    try {
      await dm.page.getByRole("main").getByText(valueWords.forPlayers(ALIAS), { exact: true }).waitFor();
      await none(dm.page);
      await layoutOk(dm.page, LAPTOP, "trashed-alias");
    } finally {
      await done(dm.context);
    }
    const own = await newPage(w.bree, w.id, "person", "Bree's notes");
    await db.query("update campaign_members m set role = 'dm' from users u where u.id = m.account_id and m.campaign_id = $1 and u.email = $2", [w.id, w.bree.email]);
    const bree = await open(LAPTOP, `/c/${w.id}/pages/${own.id}`, w.bree);
    try {
      await bree.page.getByRole("main").getByText("Only me", { exact: true }).waitFor();
      await none(bree.page);
    } finally {
      await done(bree.context);
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    /** What the DM reads of a page's alias and its number, as the server stores them. */
    const storedOf = async (w: Awaited<ReturnType<typeof world>>, id = w.mira.id) => {
      const { page } = (await (await api(w.dm, "GET", `/api/campaigns/${w.id}/pages/${id}`)).json()) as { page: { fields: Record<string, unknown>; values: { alias: string | null } } };
      return { alias: page.values.alias, number: page.fields.number ?? null };
    };
    const change = (w: Awaited<ReturnType<typeof world>>, body: object) => api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, body).then(ok);

    test(`a name and a value only you see go out with Back while they are typed, as the title's text does, at ${size.width} px (MEMBERS-FIRST-OPUS-3)`, async () => {
      const w = await world(size);
      await change(w, { alias: ALIAS });
      const session = await newPage(w.dm, w.id, "session", "The Long Pier");
      const { context, page } = await open(size, `/c/${w.id}/people`, w.dm);
      const visit = async (list: string, title: string) => {
        await page.goto(`${server.origin}/c/${w.id}/${list}`);
        await press(size, page.getByRole("main").getByRole("link", { name: new RegExp(title) }).first());
        await editorReady(page);
      };
      const back = async (title: string) => {
        await page.goBack();
        await page.getByRole("main").getByRole("link", { name: new RegExp(title) }).first().waitFor();
      };
      try {
        await visit("people", w.mira.title);
        await (await aliasOf(page, (box) => press(size, box))).getByLabel(valueWords.aliasLabel).fill("The Lamplighter");
        await back(w.mira.title);
        await waitFor("the name stored", async () => (await storedOf(w)).alias === "The Lamplighter" || null);
        // An emptied field sends nothing, and the page keeps its name.
        await visit("people", w.mira.title);
        await (await aliasOf(page, (box) => press(size, box))).getByLabel(valueWords.aliasLabel).fill("");
        await back(w.mira.title);
        await visit("sessions", session.title);
        const panel = await detailsOf(page, (line) => press(size, line));
        await press(size, addOnlyYou(panel, "Number"));
        await panel.getByLabel("Number, only you", { exact: true }).fill("12");
        await back(session.title);
        await waitFor("the value stored", async () => (await storedOf(w, session.id)).number === 12 || null);
        assert.equal((await storedOf(w)).alias, "The Lamplighter");
      } finally {
        await done(context);
      }
    });

    test(`the alias's card stays open over a name that can't be used, opens again over one the server refuses, and puts no half name back once another DM took the alias away, at ${size.width} px (MEMBERS-FIRST-OPUS-3)`, async () => {
      const w = await world(size);
      await change(w, { alias: ALIAS });
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(page);
        const card = await aliasOf(page, (box) => press(size, box));
        const name = card.getByLabel(valueWords.aliasLabel);
        await name.fill("");
        await press(size, aliasBox(page, ALIAS));
        await card.getByText(valueWords.aliasMissing, { exact: true }).waitFor();
        assert.equal(await aliasBox(page, ALIAS).getAttribute("aria-expanded"), "true");
        await press(size, aliasBox(page, ALIAS));
        await sleep(100);
        assert.equal(await card.getByText(valueWords.aliasMissing, { exact: true }).isVisible(), true, "and still, since the page keeps its old name");
        await layoutOk(page, size, "alias-missing");

        // One the server refuses comes back with its words, though the card was shut by then.
        const refuse = (route: Route) => (route.request().method() === "POST" ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "page_too_big", part: "links" }) }) : route.continue());
        await page.route("**/properties", refuse);
        await name.fill("The Lamplighter of the Long Pier");
        await press(size, aliasBox(page, ALIAS));
        await card.getByText(valueWords.aliasTooLong, { exact: true }).waitFor();
        assert.equal(await name.inputValue(), "The Lamplighter of the Long Pier");
        await layoutOk(page, size, "alias-refused");
        await page.unroute("**/properties", refuse);
        await name.fill("The Lamplighter");
        await press(size, aliasBox(page, ALIAS));
        await aliasBox(page, "The Lamplighter").waitFor();
        await card.waitFor({ state: "hidden" });

        // Taken away by another DM while a name was being typed.
        await press(size, aliasBox(page, "The Lamplighter"));
        await name.fill("The Ferr");
        await change(w, asShown(await readBy(w.dm, w.id, w.mira.id), { alias: null }));
        await page.evaluate(() => (globalThis as unknown as { document: { dispatchEvent(event: unknown): boolean }; Event: new (type: string) => unknown }).document.dispatchEvent(new (globalThis as unknown as { Event: new (type: string) => unknown }).Event("visibilitychange")));
        await card.waitFor({ state: "hidden" });
        await sleep(300);
        assert.equal((await storedOf(w)).alias, null);
      } finally {
        await done(context);
      }
    });

    test(`Remove alias is refused over a real name another DM wrote since, says so, and shows the new one once its question names it, at ${size.width} px (D-261225-16)`, async () => {
      const w = await world(size);
      const cass = await signedUpAccount(server, { displayName: "Cass" });
      await addMember(w.id, cass.email, "dm");
      await change(w, { alias: ALIAS });
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        await editorReady(page);
        const card = await aliasOf(page, (box) => press(size, box));
        await press(size, card.getByRole("button", { name: valueWords.removeAlias, exact: true }));
        const step = (name: string) => card.getByRole("group", { name: valueWords.removeStep(name) });
        await step(w.mira.title).waitFor();
        await ok(await api(cass, "POST", `/api/campaigns/${w.id}/pages/${w.mira.id}/properties`, { title: "Mira Vell, the Duke's daughter", sawAlias: true }));
        await press(size, step(w.mira.title).getByRole("button", { name: valueWords.removeAlias, exact: true }));
        await step("Mira Vell, the Duke's daughter").getByText(REVEAL_WORDS.staleValue, { exact: true }).waitFor();
        assert.equal((await storedOf(w)).alias, ALIAS, "the players still read the alias");
        assert.equal((await readBy(w.bree, w.id, w.mira.id)).title, ALIAS);
        await layoutOk(page, size, "remove-alias-stale");
        await press(size, step("Mira Vell, the Duke's daughter").getByRole("button", { name: valueWords.removeAlias, exact: true }));
        await card.waitFor({ state: "detached" });
        assert.equal((await readBy(w.bree, w.id, w.mira.id)).title, "Mira Vell, the Duke's daughter");
      } finally {
        await done(context);
      }
    });
  }

  test("a number only you see that can't be used says which can, on the line over fields out of sight too, as the field's own does (MEMBERS-FIRST-OPUS-3)", async () => {
    const w = await world(PHONE);
    const session = await newPage(w.dm, w.id, "session", "The Long Pier");
    const { context, page } = await open(PHONE, `/c/${w.id}/pages/${session.id}`, w.dm);
    try {
      await editorReady(page);
      const line = page.getByRole("region", { name: "Details", exact: true }).getByRole("button", { name: /^Details/ });
      const panel = await detailsOf(page, (at) => press(PHONE, at));
      await press(PHONE, addOnlyYou(panel, "Number"));
      await panel.getByLabel("Number, only you", { exact: true }).fill("twelve");
      await press(PHONE, line);
      const words = "Use a whole number from 0 to 10,000.";
      await line.getByText(words, { exact: true }).waitFor();
      await press(PHONE, line);
      await panel.getByText(words, { exact: true }).waitFor();
      await layoutOk(page, PHONE, "number-refused");
      await panel.getByLabel("Number, only you", { exact: true }).fill("12");
      await panel.getByLabel("Number, only you", { exact: true }).press("Enter");
      await waitFor("the number stored", async () => (await storedParts(session.id)).includes("number") || null);
      assert.equal(await panel.getByText(words, { exact: true }).count(), 0);
    } finally {
      await done(context);
    }
  });

  test("the alias's box stands beside the page's where both and Undo fit whole, else under it, and keeps its place as Undo comes", async () => {
    const w = await world(LAPTOP);
    const at = `/api/campaigns/${w.id}/pages/${w.mira.id}`;
    const seen: string[] = [];
    for (const [alias, width] of [["Bo", 1280], ["The Harbormaster of the Three Lantern Quays", 1280], ["The Harbormaster", 1024], ["The Harbormaster", 390]] as const) {
      await ok(await api(w.dm, "POST", `${at}/properties`, { alias }));
      const size = { width, height: 800, phone: width < 640 };
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.mira.id}`, w.dm);
      try {
        const box = page.getByRole("button", { name: valueWords.forPlayers(alias), exact: true });
        const own = page.getByRole("button", { name: /^Who sees this page: / });
        await box.waitFor();
        const place = async () => {
          const [a, b] = [(await box.boundingBox())!, (await own.boundingBox())!];
          const cut = await box.evaluate((el) => {
            const words = (el as unknown as { querySelector(s: string): { scrollWidth: number; clientWidth: number } }).querySelector("[data-words]");
            return words.scrollWidth > words.clientWidth;
          });
          return `${Math.abs(a.y - b.y) < 2 ? "beside" : a.y > b.y ? "under" : "over"}${cut ? ", cut" : ""} at ${Math.round(a.x)}, ${Math.round(a.y)}`;
        };
        const before = await place();
        await press(size, own);
        const picker = page.getByRole("dialog", { name: "Who sees this page", exact: true });
        // The audience it doesn't have, so each round changes it.
        await press(size, picker.getByRole("radio", { name: seen.length % 2 === 0 ? /^Only you/ : /^The party/ }));
        await press(size, picker.getByRole("button", { name: seen.length % 2 === 0 ? /^Hide/ : /^Share/ }));
        await page.getByRole("button", { name: /^Undo: / }).waitFor();
        // The page's own box is wider or narrower for its new words, so only the line of the alias's is held to.
        const after = await place();
        assert.equal(after.split(" at ")[0], before.split(" at ")[0], `${alias} at ${width} px`);
        seen.push(before.split(" at ")[0]!);
        await layoutOk(page, size, `alias-place-${seen.length}`);
      } finally {
        await done(context);
      }
    }
    assert.deepEqual(seen, ["beside", "under", "under", "under"]);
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
        assert.ok(held.includes(ALIAS) && !held.includes(w.mira.title) && !saysDead(held), held);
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
      await withoutEditor(dm);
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
      for (const held of [copied.html, copied.text]) assert.ok(held.includes(ALIAS) && !held.includes(w.mira.title) && !saysDead(held), held);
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
      await frame.getByRole("button", { name: "Delete secret", exact: true }).click();
      await frame.getByRole("group", { name: "Delete this secret? Its reveal history goes with it." }).getByRole("button", { name: "Delete secret", exact: true }).click();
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

/** What a copy or a drag put on the clipboard, and whether the app took it from the browser. */
type Clipped = { html: string; text: string; prevented: boolean };
type InText = { data: string; parentElement: InElement | null };
type InElement = { dispatchEvent(e: unknown): boolean; querySelector(s: string): InElement | null; textContent: string | null };
type InWindow = Dom & {
  document: { createTreeWalker(root: unknown, what: number): { nextNode(): InText | null }; createRange(): { setStart(n: unknown, at: number): void; setEnd(n: unknown, at: number): void }; body: InElement };
  getSelection(): { removeAllRanges(): void; addRange(range: unknown): void; selectAllChildren(n: unknown): void };
  DragEvent: new (type: string, init: object) => { defaultPrevented: boolean };
};

/**
 * Selects `part` of the first text in `root` holding `name`, both ends in
 * that text, as a double-click on a word or a drag across the name leaves
 * them, then copies it, or drags it from where it starts, as the browser
 * delivers each.
 */
async function clipPart(root: Locator, name: string, part: string, how: "copy" | "drag"): Promise<Clipped> {
  return root.evaluate(
    (el, a) => {
      const w = globalThis as unknown as InWindow;
      const walker = w.document.createTreeWalker(el, 4);
      let text: InText | null = null;
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if (n.data.includes(a.name)) {
          text = n;
          break;
        }
      }
      if (text === null || text.parentElement === null) throw new Error(`no text holds ${a.name}`);
      const from = text.data.indexOf(a.name) + a.name.indexOf(a.part);
      const range = w.document.createRange();
      range.setStart(text, from);
      range.setEnd(text, from + a.part.length);
      const selection = w.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const dt = new w.DataTransfer();
      const event = a.how === "copy" ? new w.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }) : new w.DragEvent("dragstart", { dataTransfer: dt, bubbles: true, cancelable: true });
      const went = text.parentElement.dispatchEvent(event);
      return { html: dt.getData("text/html"), text: dt.getData("text/plain"), prevented: !went };
    },
    { name, part, how },
  );
}

/** A drag of the link `link` with nothing selected, as the browser delivers it, with the link's own data on it first. */
async function dragLink(link: Locator): Promise<Clipped & { address: string }> {
  return link.evaluate((el) => {
    const w = globalThis as unknown as InWindow;
    w.getSelection().removeAllRanges();
    const dt = new w.DataTransfer();
    // What the browser puts on a link it drags: its address, and its words drawn.
    dt.setData("text/uri-list", (el as unknown as { href: string }).href);
    dt.setData("text/plain", el.textContent ?? "");
    dt.setData("text/html", `<a>${el.textContent ?? ""}</a>`);
    const went = el.dispatchEvent(new w.DragEvent("dragstart", { dataTransfer: dt, bubbles: true, cancelable: true }));
    return { html: dt.getData("text/html"), text: dt.getData("text/plain"), address: dt.getData("text/uri-list"), prevented: !went };
  });
}

/**
 * Selects the first text in the page's body holding `name`, or with
 * `all` the whole page, the title field among it, then copies or drags
 * from the page's title field, as Firefox delivers either once a click
 * moved the focus there and kept the page's selection (B3-FABLE-23).
 */
async function clipFromField(page: Page, name: string, how: "copy" | "drag", all = false): Promise<Clipped> {
  return page.evaluate(
    (a) => {
      const w = globalThis as unknown as InWindow & { document: { querySelector(s: string): InElement | null } };
      const body = w.document.querySelector(".hoard-body");
      const field = w.document.querySelector('textarea[aria-label="Title"]');
      if (body === null || field === null) throw new Error("no body or no title field");
      const walker = w.document.createTreeWalker(body, 4);
      let text: InText | null = null;
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if (n.data.includes(a.name)) {
          text = n;
          break;
        }
      }
      if (text === null) throw new Error(`no text holds ${a.name}`);
      const range = w.document.createRange();
      range.setStart(text, text.data.indexOf(a.name));
      range.setEnd(text, text.data.indexOf(a.name) + a.name.length);
      const selection = w.getSelection();
      selection.removeAllRanges();
      if (a.all) selection.selectAllChildren(w.document.body);
      else selection.addRange(range);
      const dt = new w.DataTransfer();
      const event = a.how === "copy" ? new w.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }) : new w.DragEvent("dragstart", { dataTransfer: dt, bubbles: true, cancelable: true });
      const went = field.dispatchEvent(event);
      return { html: dt.getData("text/html"), text: dt.getData("text/plain"), prevented: !went };
    },
    { name, how, all },
  );
}

/** **Select all** and a copy, as the browser delivers them from the page's own element. */
async function copyAll(page: Page): Promise<Clipped> {
  return page.evaluate(() => {
    const w = globalThis as unknown as InWindow;
    w.getSelection().selectAllChildren(w.document.body);
    const dt = new w.DataTransfer();
    const went = w.document.body.dispatchEvent(new w.ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }));
    return { html: dt.getData("text/html"), text: dt.getData("text/plain"), prevented: !went };
  });
}

/**
 * The text of the elements of class `name` in a copy's HTML, which the app
 * writes as well-formed XHTML. Read here, as the page's Trusted Types
 * policy refuses a parse of HTML from a string.
 */
function textOfClass(html: string, name: string): string {
  const out: string[] = [];
  const own = new RegExp(`class="(?:[^"]* )?${name}(?: [^"]*)?"`);
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)([\w-]+)((?:[^>"]|"[^"]*")*?)(\/?)>|([^<]+)/g)) {
    if (m[5] !== undefined) {
      if (depth > 0) out.push(m[5]);
    } else if (m[1] === "/") {
      if (depth > 0) depth--;
    } else if (m[4] !== "/") {
      if (depth > 0) depth++;
      else if (own.test(m[3] ?? "")) depth = 1;
    }
  }
  return out.join("");
}

/** That a copy or a drag holds the stored text and none of the real name, part of it or the Status only the DMs read. */
function holdsAlias(w: Awaited<ReturnType<typeof world>>, got: Clipped, what: string): void {
  // A drag goes on with the data the app set, so only a copy is taken from the browser.
  if (!what.includes("drag")) assert.ok(got.prevented, `${what}: the app took it from the browser`);
  for (const held of [got.html, got.text]) {
    assert.ok(held.includes(ALIAS), `${what}: ${held}`);
    for (const part of [w.mira.title, "Mira", "Vel"]) assert.ok(!held.includes(part), `${what} holds ${part}: ${held}`);
    assert.ok(!saysDead(held), `${what}: ${held}`);
  }
}

/**
 * A copy or a drag of part of a name drawn live (M4C3-ASTRA-07,
 * M4C3-OPUS-12, B3-FABLE-18, B3-FABLE-22): a selection with both ends
 * inside a mention's drawn name, in the body drawn without the editor and
 * in the editor's view, a drag of it or of the mention's link, a pages
 * field's entry in the panel, and **Select all** from outside the page's
 * text, each carrying the stored text and never the real name drawn.
 */
describe("a copy or a drag of a name drawn live", () => {
  const size = LAPTOP;
  const real = (w: Awaited<ReturnType<typeof world>>) => w.mira.title;

  test("in the body drawn without the editor, a part of the name, the whole name, a drag of either or of the link, and Select all carry the stored text (M4C3-ASTRA-07, M4C3-OPUS-12, B3-FABLE-18)", async () => {
    const w = await world(size);
    // A typed page link to her too, whose Status mark the DM reads as Dead in words for a screen reader.
    const [m, l] = [randomUUID(), randomUUID()];
    const linked = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: m, text: w.mira.title } }, { type: "text", text: " at dawn, by " }, { type: "text", text: "the harbor", marks: [{ type: "pageLink", attrs: { link: l } }] }, { type: "text", text: "." }] }] };
    const { rows: revs } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [w.docks.id]);
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${w.docks.id}/body`, { baseRev: revs[0]!.body_rev, saveId: randomUUID(), doc: linked, newLinks: { [m]: w.mira.id, [l]: w.mira.id } }));
    await hidden(w);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await withoutEditor(dm);
      const body = dm.page.locator(".hoard-body").first();
      await body.locator(".hoard-mention-link", { hasText: real(w) }).waitFor();
      for (const how of ["copy", "drag"] as const) {
        holdsAlias(w, await clipPart(body, real(w), "Vel", how), `a ${how} of a part of a word`);
        holdsAlias(w, await clipPart(body, real(w), real(w), how), `a ${how} of the whole name`);
      }
      const link = await dragLink(body.locator(".hoard-mention-link").first());
      holdsAlias(w, link, "a drag of the link");
      assert.ok(link.address.endsWith(`/pages/${w.mira.id}`), link.address);
      assert.ok(link.html.includes(`data-hoard-page="${w.mira.id}"`), link.html);
      const all = await copyAll(dm.page);
      assert.ok(all.prevented, "Select all");
      const text = textOfClass(all.html, "hoard-body");
      assert.equal(text, `Ask ${ALIAS} at dawn, by the harbor.`);
      assert.ok(all.text.includes(`Ask ${ALIAS} at dawn, by the harbor.`), all.text);
      // What the selection holds outside the page's text stays as drawn.
      assert.ok(all.text.includes(w.docks.title), all.text);
    } finally {
      await done(dm.context);
    }
  });

  test("a copy or a drag from the title field leaves the field's own selection to the browser while the page's selection holds a drawn name, Select all's included (B3-FABLE-23)", async () => {
    const w = await world(size);
    await hidden(w);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await withoutEditor(dm);
      await dm.page.locator(".hoard-body .hoard-mention-link", { hasText: real(w) }).waitFor();
      await dm.page.getByRole("textbox", { name: "Title" }).waitFor();
      // A drag takes the page's selection only when it holds what is dragged, as one after Select all holds the field.
      for (const how of ["copy", "drag"] as const) {
        for (const all of [false, true]) assert.deepEqual(await clipFromField(dm.page, real(w), how, all), { html: "", text: "", prevented: false }, `a ${how} from the title field${all ? " after Select all" : ""}`);
      }
      // The same selection copied from the body is the app's, so the field's copy above was left alone for being the field's.
      holdsAlias(w, await clipPart(dm.page.locator(".hoard-body").first(), real(w), real(w), "copy"), "a copy from the body");
    } finally {
      await done(dm.context);
    }
  });

  test("in the editor, a part of the name its view draws and Select all from outside the editor carry the stored text (B3-FABLE-22, B3-FABLE-18)", async () => {
    const w = await world(size);
    await hidden(w);
    const dm = await open(size, `/c/${w.id}/pages/${w.docks.id}`, w.dm);
    try {
      await editorReady(dm.page);
      const editor = editorOf(dm.page);
      await editor.locator(".hoard-mention-link", { hasText: real(w) }).waitFor();
      holdsAlias(w, await clipPart(editor, real(w), "Vel", "copy"), "a copy of a part of a word");
      holdsAlias(w, await clipPart(editor, real(w), real(w), "copy"), "a copy of the whole name");
      const all = await copyAll(dm.page);
      assert.ok(all.prevented, "Select all");
      const text = textOfClass(all.html, "hoard-editor");
      assert.ok(text.includes(`Ask ${ALIAS} at dawn.`) && !text.includes(real(w)) && !saysDead(text), text);
    } finally {
      await done(dm.context);
    }
  });

  test("a pasted mention's span gives the mention the stored text it names, never the words drawn inside it (M4C3-OPUS-12)", async () => {
    const w = await world(size);
    await hidden(w);
    const notes = await newPage(w.dm, w.id, "lore", "Notes");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${notes.id}/audience`, { audience: "party" }));
    const into = await open(size, `/c/${w.id}/pages/${notes.id}`, w.dm);
    try {
      await editorReady(into.page);
      await editorOf(into.page).focus();
      // A span as a drag no listener saw would carry it from the body drawn without the editor: the name drawn, with its Status in words.
      const drawn = `<span class="hoard-mention" data-type="pageMention" data-hoard-page="${w.mira.id}" data-text="${ALIAS}"><a class="hoard-mention-link" href="/c/${w.id}/pages/${w.mira.id}" data-hoard-page="${w.mira.id}"><span class="hoard-link-name">${w.mira.title}</span><span class="hoard-sr">, dead</span></a></span>`;
      await pasteInto(into.page, { html: `<p>Ask ${drawn} at dawn.</p>`, text: `Ask ${w.mira.title}, dead at dawn.` });
      // The editor's own copy of it at once, before its save answers with the label, holds the text the paste gave it.
      await selectAll(into.page);
      const copied = await clip(into.page, "copy");
      assert.equal(copied.text, `Ask ${ALIAS} at dawn.`);
      assert.ok(copied.html.includes(`>${ALIAS}</span>`) && !copied.html.includes(w.mira.title) && !saysDead(copied.html), copied.html);
      await savedNow(into.page);
      await waitFor("the paste stored", async () => (await storedText(notes.id)).includes(ALIAS) || null);
      await nothingHidden(w, notes.id);
    } finally {
      await done(into.context);
    }
  });

  test("a pages field's entry in the panel, a part of its name, the whole name and a drag of its link, carries its stored text (M4C3-OPUS-12)", async () => {
    const w = await world(size);
    const quest = await newPage(w.dm, w.id, "quest", "The Lamp");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${quest.id}/properties`, { fields: { giver: [{ pageId: w.mira.id }] } }));
    await hidden(w);
    const dm = await open(size, `/c/${w.id}/pages/${quest.id}`, w.dm);
    try {
      const panel = await detailsOf(dm.page);
      const entry = panel.getByRole("link", { name: new RegExp(real(w).slice(0, 20)) });
      await entry.waitFor();
      for (const how of ["copy", "drag"] as const) {
        holdsAlias(w, await clipPart(panel, real(w), "Vel", how), `a ${how} of a part of a word`);
        holdsAlias(w, await clipPart(panel, real(w), real(w), how), `a ${how} of the whole name`);
      }
      const link = await dragLink(entry);
      holdsAlias(w, link, "a drag of the link");
      assert.ok(link.address.endsWith(`/pages/${w.mira.id}`), link.address);
    } finally {
      await done(dm.context);
    }
  });

  test("after another DM's hide, an edit of the body that names neither page gives the panel's entries their stored text, the page-wide one's, the one only the DMs read and one whose page then went to the trash (M4C3-SOL-07)", async () => {
    const w = await world(size);
    const quest = await newPage(w.dm, w.id, "quest", "The Lamp");
    const salt = await newPage(w.dm, w.id, "place", "Saltmere");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${quest.id}/properties`, { fields: { giver: [{ pageId: w.mira.id }] } }));
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${quest.id}/properties`, { trueValues: { location: [{ pageId: salt.id }] } }));
    const dm = await open(size, `/c/${w.id}/pages/${quest.id}`, w.dm);
    try {
      await editorReady(dm.page);
      const panel = await detailsOf(dm.page);
      const giver = panel.locator(`[data-type="pageMention"][data-hoard-page="${w.mira.id}"]`);
      const only = panel.locator(`[data-type="pageMention"][data-hoard-page="${salt.id}"]`);
      await giver.waitFor();
      await only.waitFor();
      assert.deepEqual([await giver.getAttribute("data-text"), await only.getAttribute("data-text")], [real(w), "Saltmere"]);
      // Another DM's tab hides both names, which rewrites the quest's fields and moves no revision of its body.
      await hidden(w);
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${salt.id}/properties`, { alias: "The Salt Cellar" }));
      // To the end of the text by keys: a click on the line could land on the mention, which is a link, as long as the title.
      await editorOf(dm.page).focus();
      await dm.page.keyboard.press("ControlOrMeta+End");
      await dm.page.keyboard.type(" Bring rope.");
      await savedNow(dm.page);
      await waitFor("each entry holds its stored text", async () => ((await giver.getAttribute("data-text")) === ALIAS && (await only.getAttribute("data-text")) === "The Salt Cellar") || null);
      assert.ok(((await giver.textContent()) ?? "").includes(real(w)) && (await only.textContent()) === "Saltmere", "each still draws the name its DM reads");
      holdsAlias(w, await clipPart(panel, real(w), real(w), "copy"), "a copy of the Quest giver's whole name");
      // Moved to the trash, her entry draws its stored text, which the next save's answer gave it. The copy left its
      // selection in the panel, which the editor would type nothing over.
      await trash(w);
      await dm.page.evaluate(() => (globalThis as unknown as InWindow).getSelection().removeAllRanges());
      await editorOf(dm.page).focus();
      await dm.page.keyboard.press("ControlOrMeta+End");
      await dm.page.keyboard.type(" And a lamp.");
      await savedNow(dm.page);
      await waitFor("the entry leaves the map", async () => (await giver.count()) === 0 || null);
      const drawn = (await panel.textContent()) ?? "";
      assert.ok(drawn.includes(ALIAS) && !drawn.includes(real(w)), drawn);
    } finally {
      await done(dm.context);
    }
  });
});

/**
 * What a DM types goes to nobody they were not shown as its typing began
 * (docs/design/m4-audiences.md, D-261225-15), and over no value they have
 * not read (D-261225-21): where another DM shared the
 * value meanwhile, or wrote another, the text stays in its field, which
 * says so and asks. It is asked once, the text is never lost, and a DM
 * alone is asked only over what they changed on another device meanwhile.
 */
describe("a text that would go over something its DM has not seen (D-261225-15, D-261225-21)", () => {
  /** The page as Lio's DM world has it: a class only the DMs see and an alias over the real name, with Cass as a second DM. */
  const shared = async (size: Size) => {
    const w = await world(size);
    const cass = await signedUpAccount(server, { displayName: "Cass" });
    await addMember(w.id, cass.email, "dm");
    const lio = await newPage(w.dm, w.id, "character", "Lio Vell");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${lio.id}/properties`, { alias: "The Lamplighter", trueValues: { class: "Duelist 3" } }));
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${lio.id}/audience`, { audience: "party" }));
    const bree = (await db.query<{ id: string }>("select id from users where email = $1", [w.bree.email])).rows[0]!.id;
    const setFor = async (account: TestAccount, key: "title" | "class", audience: "dms" | "party" | "chosen") => {
      const item = key === "title" ? { kind: "title" } : { kind: "field", key };
      await ok(await api(account, "POST", `/api/campaigns/${w.id}/pages/${lio.id}/audience`, asShown(await readBy(account, w.id, lio.id), { audience, item, ...(audience === "chosen" ? { readers: [bree] } : {}) })));
    };
    const reads = async (account: TestAccount) => {
      const page = await readBy(account, w.id, lio.id);
      return { title: page.title, class: page.fields.class ?? null };
    };
    return { ...w, cass, lio, setFor, breeReads: () => reads(w.bree), stored: () => reads(w.dm) };
  };
  /** What the page sent to the properties route, which a question must send nothing to. */
  const sentBy = (page: Page): string[] => {
    const sent: string[] = [];
    page.on("request", (request) => void (request.method() === "POST" && request.url().endsWith("/properties") && sent.push(request.postData() ?? "")));
    return sent;
  };
  const asks = (at: Page | Locator, words: string) => at.getByRole("group", { name: `${words} Your change isn't saved yet.`, exact: true });
  const button = (step: Locator, name: string) => step.getByRole("button", { name, exact: true });
  /** The tab is shown again, as when its person comes back to it. */
  const shownAgain = (page: Page) =>
    page.evaluate(() => {
      const w = globalThis as unknown as { document: { dispatchEvent(event: unknown): boolean }; Event: new (type: string) => unknown };
      w.document.dispatchEvent(new w.Event("visibilitychange"));
    });
  /** Once it has read the page again too. */
  const comesBack = async (page: Page) => {
    const answered = page.waitForResponse((res) => res.request().method() === "GET" && /\/pages\/[0-9a-f-]{36}$/.test(res.url()));
    await shownAgain(page);
    await answered;
    await draws(page);
  };
  const says = (page: Page, words: string) => waitFor(`the page to say ${words}`, async () => (await status(page)) === words || null);
  const PARTY = "The party sees Class and level now.";
  const BREE = "Bree sees Class and level now.";
  /** Any of the questions, whatever it says changed. */
  const ANY = /Your change isn't saved yet\.$/;

  for (const size of [PHONE, LAPTOP]) {
    test(`a value stays in its field and asks once, and goes for them too, hidden from them, or not at all, at ${size.width} px`, async () => {
      const w = await shared(size);
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
      try {
        await editorReady(page);
        const panel = await detailsOf(page, (line) => press(size, line));
        const sent = sentBy(page);
        const field = panel.getByLabel(/^Class and level, (only the DMs|shared with)/);
        await field.fill("Duelist 4, the Duke's");
        await w.setFor(w.cass, "class", "party");
        await field.press("Enter");
        const step = asks(panel, PARTY);
        await step.waitFor();
        assert.deepEqual([await field.inputValue(), (await w.breeReads()).class], ["Duelist 4, the Duke's", "Duelist 3"]);
        await says(page, "Not saved yet");
        await layoutOk(page, size, "more-see-value");
        // Typed on and left again, it stands and sends nothing more.
        await field.fill("Duelist 4, the Duke's spy");
        await field.press("Enter");
        await field.blur();
        assert.deepEqual([await step.count(), sent.length], [1, 1]);
        if (size === PHONE) {
          // Folded with the question open, the line over the fields says so.
          const line = page.getByRole("region", { name: "Details", exact: true }).getByRole("button", { name: /^Details/ });
          await press(size, line);
          await line.getByText("Class and level isn't saved yet", { exact: true }).waitFor();
          await press(size, line);
        }
        await press(size, button(step, "Save for the party too"));
        await step.waitFor({ state: "detached" });
        await waitFor("Bree to read it", async () => (await w.breeReads()).class === "Duelist 4, the Duke's spy" || null);
        await says(page, "Saved");

        // Typed for those who see it now, it asks nothing. Hidden and shared with Bree alone while it is typed, it does.
        await field.fill("Duelist 5");
        await field.press("Enter");
        await waitFor("the value stored", async () => (await w.breeReads()).class === "Duelist 5" || null);
        await w.setFor(w.cass, "class", "dms");
        await comesBack(page);
        await field.fill("Duelist 6, a traitor");
        await w.setFor(w.cass, "class", "chosen");
        await comesBack(page);
        const known = sent.length;
        await field.press("Enter");
        const hers = asks(panel, BREE);
        await hers.waitFor();
        await says(page, "Not saved yet");
        assert.equal(sent.length, known, "the screen knew, and asked without a request");
        await press(size, button(hers, "Hide it and save"));
        await hers.waitFor({ state: "detached" });
        await waitFor("the value stored", async () => (await w.stored()).class === "Duelist 6, a traitor" || null);
        assert.equal((await w.breeReads()).class, null);
        await says(page, "Saved");

        // **Discard** drops what was typed.
        await field.fill("Duelist 7");
        await w.setFor(w.cass, "class", "party");
        await field.press("Enter");
        await step.waitFor();
        await press(size, button(step, "Discard"));
        await step.waitFor({ state: "detached" });
        assert.equal(await field.inputValue(), "Duelist 6, a traitor");
        await says(page, "Saved");
        await field.blur();
        await draws(page);
        assert.deepEqual(await w.stored(), { title: "Lio Vell", class: "Duelist 6, a traitor" });
      } finally {
        await done(context);
      }
    });

    test(`a real name stays in the title and asks once at its pause, also after its page was left and the tab loaded again, at ${size.width} px`, async () => {
      const w = await shared(size);
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
      try {
        await editorReady(page);
        const sent = sentBy(page);
        const title = page.getByRole("textbox", { name: "Title", exact: true });
        await title.fill("Lio Vell, the Duke's spy");
        await w.setFor(w.cass, "title", "party");
        const step = asks(page, "The party sees the real name now.");
        await step.waitFor();
        assert.deepEqual([await title.inputValue(), (await w.breeReads()).title], ["Lio Vell, the Duke's spy", "Lio Vell"], "Bree reads the name as stored");
        assert.equal(await page.getByRole("link", { name: "1 page not saved" }).count(), 0, "the question is on this very page");
        await says(page, "Not saved yet");
        await layoutOk(page, size, "more-see-title");
        await title.press("End");
        await title.pressSequentially("!");
        await sleep(1_500);
        assert.deepEqual([await step.count(), sent.length], [1, 1]);
        await press(size, button(step, "Discard"));
        assert.equal(await title.inputValue(), "Lio Vell");
        await says(page, "Saved");

        // Left before the server's word, the name waits in the page's copy on this device, which the header says.
        await w.setFor(w.cass, "title", "dms");
        await comesBack(page);
        await title.fill("Lio Vell, the Duke's heir");
        await w.setFor(w.cass, "title", "chosen");
        await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
        const waits = page.getByRole("link", { name: "1 page not saved" });
        await waits.waitFor();
        await page.reload();
        await waits.waitFor();
        assert.equal((await w.stored()).title, "Lio Vell");
        await press(size, waits);
        const hers = asks(page, "Bree sees the real name now.");
        await hers.waitFor();
        assert.equal(await title.inputValue(), "Lio Vell, the Duke's heir");
        await press(size, button(hers, "Hide it and save"));
        await hers.waitFor({ state: "detached" });
        await waitFor("the name stored", async () => (await w.stored()).title === "Lio Vell, the Duke's heir" || null);
        assert.equal((await w.breeReads()).title, "The Lamplighter");
        assert.equal(await waits.count(), 0);
        await says(page, "Saved");
      } finally {
        await done(context);
      }
    });
  }

  test("a value left with its page asks as the page opens again, and where nobody more sees it by then it is saved without a word", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    const field = page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/);
    const leaves = async () => {
      const refused = page.waitForResponse((res) => res.url().endsWith("/properties"));
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      assert.equal((await refused).status(), 409);
    };
    const comes = async () => {
      await page.getByRole("main").getByRole("link", { name: /Lio Vell/ }).first().click();
      await editorReady(page);
    };
    try {
      await editorReady(page);
      await field.fill("Duelist 4");
      await w.setFor(w.cass, "class", "party");
      await leaves();
      await comes();
      await asks(page, PARTY).waitFor();
      assert.deepEqual([await field.inputValue(), (await w.stored()).class], ["Duelist 4", "Duelist 3"]);
      // Left once more with no word, and hidden again meanwhile.
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      await w.setFor(w.cass, "class", "dms");
      await comes();
      await waitFor("the value stored", async () => (await w.stored()).class === "Duelist 4" || null);
      assert.equal(await asks(page, PARTY).count(), 0);
    } finally {
      await done(context);
    }
  });

  test("a value not stored yet lives with the page's copy: the header and Sign out count it, a reload keeps it, and it asks as the page opens again", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    const field = page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/);
    const waits = page.getByRole("link", { name: "1 page not saved" });
    try {
      await editorReady(page);
      await field.fill("Duelist 4");
      await w.setFor(w.cass, "class", "party");
      await field.press("Enter");
      await asks(page, PARTY).waitFor();
      // Newer text than the one the question came for, never left.
      await field.fill("Duelist 4, the Duke's");
      await page.reload();
      await asks(page, PARTY).waitFor();
      assert.equal(await field.inputValue(), "Duelist 4, the Duke's");
      assert.equal(await waits.count(), 0, "the question is on this very page");
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      await waits.waitFor();
      await page.getByRole("button", { name: "Account: Ash" }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.getByText(/^Changes to Lio Vell aren't saved yet\./).waitFor();
      await page.getByRole("button", { name: "Stay", exact: true }).click();
      await page.keyboard.press("Escape");
      await waits.click();
      await asks(page, PARTY).waitFor();
      await button(asks(page, PARTY), "Save for the party too").click();
      await waitFor("the value stored", async () => (await w.breeReads()).class === "Duelist 4, the Duke's" || null);
      await says(page, "Saved");
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      await draws(page);
      assert.equal(await waits.count(), 0);
    } finally {
      await done(context);
    }
  });

  /** From the page's next load on, the device takes no copy of a page. */
  const keepsNone = async (context: BrowserContext, page: Page) => {
    await context.addInitScript(`
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (String(key).startsWith("hoard.draft.")) throw new DOMException("full", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    `);
    await page.reload();
    await editorReady(page);
  };

  test("a value typed in a tab that can keep no copy waits in the tab: the header, Sign out and its page's next screen have it", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await keepsNone(context, page);
      const field = page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/);
      await field.fill("Duelist 4");
      await w.setFor(w.cass, "class", "party");
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      const waits = page.getByRole("link", { name: "1 page not saved" });
      await waits.waitFor();
      assert.equal((await w.stored()).class, "Duelist 3");
      await page.getByRole("button", { name: "Account: Ash" }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.getByText(/^Changes to Lio Vell aren't saved yet\./).waitFor();
      await page.getByRole("button", { name: "Stay", exact: true }).click();
      await page.keyboard.press("Escape");
      await waits.click();
      await asks(page, PARTY).waitFor();
      assert.equal(await field.inputValue(), "Duelist 4");
      await button(asks(page, PARTY), "Hide it and save").click();
      await waitFor("the value stored", async () => (await w.stored()).class === "Duelist 4" || null);
      assert.equal((await w.breeReads()).class, null);
    } finally {
      await done(context);
    }
  });

  test("a value kept in a tab that can keep no copy goes, and its page's name with it, once its DM is made a Player elsewhere (NL-04)", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await keepsNone(context, page);
      await page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/).fill("Duelist 4");
      await w.setFor(w.cass, "class", "party");
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      const waits = page.getByRole("link", { name: "1 page not saved" });
      await waits.waitFor();
      await db.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = (select id from users where email = $2)", [w.id, w.dm.email]);
      await shownAgain(page);
      await waits.waitFor({ state: "detached" });
    } finally {
      await done(context);
    }
  });

  test("an older answer of the campaign, as a Player's or that it is gone, takes no value a tab kept once a newer one is its DM's (NL-09)", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await keepsNone(context, page);
      await page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/).fill("Duelist 4");
      await w.setFor(w.cass, "class", "party");
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      const waits = page.getByRole("link", { name: "1 page not saved" });
      await waits.waitFor();
      const ofCampaign = (at: { url(): string }) => new URL(at.url()).pathname === `/api/campaigns/${w.id}`;
      for (const gone of [false, true]) {
        const hold = Promise.withResolvers<void>();
        await page.route(
          `**/api/campaigns/${w.id}`,
          async (route) => {
            const response = await route.fetch();
            await hold.promise;
            await route.fulfill(gone ? { status: 404, json: { error: "not_found" } } : { response, json: { ...((await response.json()) as object), role: "player" } });
          },
          { times: 1 },
        );
        const older = page.waitForRequest(ofCampaign);
        await shownAgain(page);
        await older;
        const newer = page.waitForResponse(ofCampaign);
        await shownAgain(page);
        assert.equal(((await (await newer).json()) as { role: string }).role, "dm");
        const late = page.waitForResponse(ofCampaign);
        hold.resolve();
        await (await late).finished();
        await draws(page);
        assert.equal(await waits.count(), 1, `${gone}`);
      }
    } finally {
      await done(context);
    }
  });

  test("a text whose field is gone from a Player's own page is there once the page is left and opened again, in a tab that can keep no copy (WYS-SOL-10)", async () => {
    const w = await shared(LAPTOP);
    const own = await newPage(w.bree, w.id, "character", "Bree's Wren");
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${own.id}`, w.bree);
    try {
      await keepsNone(context, page);
      const panel = page.getByRole("complementary", { name: "Properties" });
      await panel.getByRole("button", { name: "Add Class and level", exact: true }).click();
      await panel.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await ok(await api(w.bree, "POST", `/api/campaigns/${w.id}/pages/${own.id}/type`, { type: "lore" }));
      await comesBack(page);
      const gone = page.getByText("Class and level isn't part of a Lore page any more, so your change to it wasn't saved. It's still in this tab.", { exact: true });
      await gone.waitFor();
      await page.getByRole("navigation").getByRole("link", { name: "Characters" }).first().click();
      await gone.waitFor({ state: "detached" });
      await page.getByRole("link", { name: "1 page not saved" }).click();
      await gone.waitFor();
      await button(page.getByRole("main"), "Discard").click();
      await button(page.getByRole("group", { name: "Discard this change to Class and level? This can't be undone.", exact: true }), "Discard").click();
      await gone.waitFor({ state: "detached" });
      await says(page, "Saved");
    } finally {
      await done(context);
    }
  });

  test("the browser asks before a reload takes a value typed in the page's second tab, which keeps no copy of it, and nothing in the first, which does (SAY-OPUS-8)", async () => {
    const w = await shared(LAPTOP);
    const { context, page: first } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await editorReady(first);
      const second = await context.newPage();
      await second.goto(first.url());
      await second.getByText("This page is open for editing in another tab.", { exact: true }).waitFor();
      const field = (page: Page) => page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/);
      const asked: string[] = [];
      let stay = true;
      for (const page of [first, second]) {
        page.on("dialog", (dialog) => {
          asked.push(`${page === first ? "first" : "second"} ${dialog.type()}`);
          void (stay ? dialog.dismiss() : dialog.accept());
        });
      }
      const reload = (page: Page) => page.evaluate(() => (globalThis as unknown as { location: { reload(): void } }).location.reload());
      await field(second).click();
      await field(second).fill("Duelist 4");
      await reload(second);
      await waitFor("the browser's question", () => asked.length > 0);
      assert.equal(await field(second).inputValue(), "Duelist 4", "staying keeps the text");
      stay = false;
      await reload(second);
      await waitFor("what the page has stored", async () => (await field(second).inputValue({ timeout: 1_000 }).catch(() => null)) === "Duelist 3");
      assert.deepEqual(asked.splice(0), ["second beforeunload", "second beforeunload"]);
      stay = true;
      await field(first).click();
      await field(first).fill("Duelist 5");
      await waitFor("the text in the device's copy", () => first.evaluate(() => Object.entries((globalThis as unknown as { localStorage: Record<string, string> }).localStorage).some(([key, value]) => key.startsWith("hoard.draft.") && value.includes("Duelist 5"))));
      await first.reload();
      await editorReady(first);
      await waitFor("the text the copy kept, stored", async () => (await field(first).inputValue()) === "Duelist 5" && (await w.stored()).class === "Duelist 5");
      assert.deepEqual(asked, []);
    } finally {
      await done(context);
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    test(`two DMs who typed offline are both asked before either goes over a third one's, each about the value stored by then, at ${size.width} px (D-261225-21)`, async () => {
      const w = await shared(size);
      const third = await signedUpAccount(server, { displayName: "Dell" });
      await addMember(w.id, third.email, "dm");
      const path = `/c/${w.id}/pages/${w.lio.id}`;
      const [ash, cass] = [await open(size, path, w.dm), await open(size, path, w.cass)];
      const on = async ({ page }: { page: Page }) => {
        await editorReady(page);
        const panel = await detailsOf(page, (line) => press(size, line));
        return { page, panel, title: page.getByRole("textbox", { name: "Title", exact: true }), field: panel.getByLabel(/^Class and level, (only the DMs|shared with)/) };
      };
      try {
        const [a, c] = [await on(ash), await on(cass)];
        await ash.context.setOffline(true);
        await cass.context.setOffline(true);
        await a.field.fill("Duelist 4");
        await a.field.press("Enter");
        await a.title.fill("Lio of the Lamps");
        await a.title.press("Enter");
        await c.field.fill("Duelist 5");
        await c.field.press("Enter");
        await ok(await api(third, "POST", `/api/campaigns/${w.id}/pages/${w.lio.id}/properties`, { title: "Lio Marsh", sawAlias: true, saw: { title: { kind: "dms", readers: [] } }, trueValues: { class: "Bard 1" } }));
        await ash.context.setOffline(false);
        await cass.context.setOffline(false);
        const bard = 'Class and level is now "Bard 1".';
        await asks(a.panel, bard).waitFor();
        await asks(c.panel, bard).waitFor();
        const name = asks(a.page, 'The real name is now "Lio Marsh".');
        await name.waitFor();
        assert.deepEqual([await a.field.inputValue(), await c.field.inputValue(), await a.title.inputValue(), await w.stored()], ["Duelist 4", "Duelist 5", "Lio of the Lamps", { title: "Lio Marsh", class: "Bard 1" }]);
        await says(a.page, "Not saved yet");
        await layoutOk(a.page, size, "newer-value");
        assert.equal(await button(asks(a.panel, bard), "Hide it and save").count(), 0, "nobody else reads it");
        await press(size, button(name, "Discard"));
        assert.equal(await a.title.inputValue(), "Lio Marsh");
        await press(size, button(asks(a.panel, bard), "Save my change"));
        await waitFor("Ash's value stored", async () => (await w.stored()).class === "Duelist 4" || null);
        await says(a.page, "Saved");
        // Cass said yes to going over "Bard 1", which is gone, and the party reads the value by now.
        await w.setFor(w.dm, "class", "party");
        await press(size, button(asks(c.panel, bard), "Save my change"));
        const both = asks(c.panel, 'Class and level is now "Duelist 4", and the party sees it.');
        await both.waitFor();
        await layoutOk(c.page, size, "newer-value-shared");
        assert.deepEqual([await c.field.inputValue(), (await w.breeReads()).class], ["Duelist 5", "Duelist 4"]);
        await press(size, button(both, "Hide it and save"));
        await waitFor("Cass's value stored", async () => (await w.stored()).class === "Duelist 5" || null);
        assert.equal((await w.breeReads()).class, null);
        await says(c.page, "Saved");
      } finally {
        await done(ash.context);
        await done(cass.context);
      }
    });
  }

  for (const size of [PHONE, LAPTOP]) {
    test(`a text whose field another DM's Change type takes away stays above the page's words, to copy or discard, at ${size.width} px (SAY-OPUS-7)`, async () => {
      const w = await shared(size);
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
      try {
        await editorReady(page);
        const panel = await detailsOf(page, (line) => press(size, line));
        const field = panel.getByLabel(/^Class and level, (only the DMs|shared with)/);
        await field.fill("Duelist 4, the Duke's");
        await w.setFor(w.cass, "class", "party");
        await field.press("Enter");
        await asks(panel, PARTY).waitFor();
        await ok(await api(w.cass, "POST", `/api/campaigns/${w.id}/pages/${w.lio.id}/type`, { type: "lore" }));
        await comesBack(page);
        const gone = page.getByText("Class and level isn't part of a Lore page any more, so your change to it wasn't saved. It's kept on this device.", { exact: true });
        await gone.waitFor();
        assert.equal(await page.getByRole("group", { name: ANY }).count(), 0);
        await says(page, "Not saved yet");
        await layoutOk(page, size, "field-gone");
        await page.reload();
        await editorReady(page);
        await gone.waitFor();
        assert.equal(await gone.count(), 1);
        await says(page, "Not saved yet");
        await press(size, button(page.getByRole("main"), "Discard"));
        const step = page.getByRole("group", { name: "Discard this change to Class and level? This can't be undone.", exact: true });
        await press(size, button(step, "Discard"));
        await gone.waitFor({ state: "detached" });
        await says(page, "Saved");
      } finally {
        await done(context);
      }
    });
  }

  // At 390 px Saved fits on the row under this page's title and Saving… just doesn't, and at 410 px the same goes for Saving… and Not saved yet.
  for (const width of [390, 410]) {
    test(`a press right after typing meets what it was made on, as Saving… takes the place of Saved or of Not saved yet, under a Status that others read otherwise, at ${width} px`, async () => {
      const size: Size = { width, height: 740, phone: true };
      const w = await shared(size);
      const at = `/api/campaigns/${w.id}/pages/${w.lio.id}/properties`;
      await ok(await api(w.dm, "POST", at, { fields: { status: "alive" } }));
      await ok(await api(w.dm, "POST", at, { trueValues: { status: "dead" } }));
      const { context, page } = await open(size, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
      try {
        await editorReady(page);
        const panel = await detailsOf(page, (line) => press(size, line));
        const field = panel.getByLabel(/^Class and level, (only the DMs|shared with)/);
        const box = aliasBox(page, "The Lamplighter");
        const card = page.getByRole("group", { name: valueWords.alias, exact: true });
        for (const [text, opens] of [["Duelist 4", true], ["Duelist 5", false]] as const) {
          await says(page, "Saved");
          await field.fill(text);
          await press(size, box);
          assert.equal(await card.count(), opens ? 1 : 0, `${text}: the press ${opens ? "opens" : "shuts"} the card`);
          await waitFor(`${text} stored`, async () => (await w.stored()).class === text || null);
        }
        // One text asks, and another is typed and saved meanwhile.
        await says(page, "Saved");
        await field.fill("Duelist 6");
        await w.setFor(w.cass, "class", "party");
        await field.press("Enter");
        await asks(panel, PARTY).waitFor();
        await says(page, "Not saved yet");
        await page.getByRole("textbox", { name: "Title", exact: true }).fill("Lio of the Vell");
        await press(size, box);
        assert.equal(await card.count(), 1, "the press opens the card beside a question");
        await waitFor("the title stored", async () => (await w.stored()).title === "Lio of the Vell" || null);
        await says(page, "Not saved yet");
      } finally {
        await done(context);
      }
    });
  }

  test("the row under a page's title is as high with Saving… as with what it takes the place of, Saved or Not saved yet, with a Status that others read otherwise, at every width where one of them just doesn't fit", async () => {
    const w = await shared(LAPTOP);
    const bree = (await db.query<{ id: string }>("select id from users where email = $1", [w.bree.email])).rows[0]!.id;
    const write = async (page: PageAnswer, body: object) => ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${page.id}/properties`, body));
    const person = async (title: string, status: string) => {
      const made = await newPage(w.dm, w.id, "person", title);
      await write(made, { fields: { status: "alive" } });
      await write(made, { trueValues: { status } });
      await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${made.id}/audience`, { audience: "party" }));
      return made;
    };
    const chosen = await person("Mira Vell", "missing");
    await ok(await api(w.dm, "POST", `/api/campaigns/${w.id}/pages/${chosen.id}/audience`, asShown(await readBy(w.dm, w.id, chosen.id), { audience: "chosen", readers: [bree], item: { kind: "field", key: "status" } })));
    // On a phone, a tablet and beside the details. Between these ranges every word fits on the row, or none does.
    const widths = [[320, 460], [630, 750], [1030, 1070]].flatMap(([from, to]) => Array.from({ length: (to! - from!) / 10 + 1 }, (_, i) => from! + 10 * i));
    const moved: string[] = [];
    for (const [kind, made] of [["only the DM's", await person("Tobben Lusk", "dead")], ["Bree's", chosen]] as const) {
      const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${made.id}`, w.dm);
      try {
        await editorReady(page);
        // Each write waits until it is let go, and then the server has no room for it.
        const held: Array<() => void> = [];
        await page.route("**/properties", async (route) => {
          await new Promise<void>((go) => held.push(go));
          await route.fulfill({ status: 409, json: { error: "page_space" } });
        });
        const refuse = async () => (await waitFor("a write", () => held.shift()))();
        const heights = async (words: string) => {
          await says(page, words);
          const read: number[] = [];
          for (const width of widths) {
            await page.setViewportSize({ width, height: 800 });
            // The first time the screen's parts for this width come up, and the second time they stand.
            await draws(page);
            await draws(page);
            read.push(await page.getByRole("status", { name: "Autosave" }).evaluate((el) => Math.round((el as unknown as { parentElement: { offsetHeight: number } }).parentElement.offsetHeight)));
          }
          return read;
        };
        const save = async (field: Locator, text: string) => {
          await field.fill(text);
          await field.press("Enter");
        };
        const check = async (before: string, saves: () => Promise<void>) => {
          const stood = await heights(before);
          await page.setViewportSize({ width: LAPTOP.width, height: LAPTOP.height });
          await saves();
          const saving = await heights("Saving…");
          widths.forEach((width, i) => {
            if (stood[i] !== saving[i]) moved.push(`${kind}, ${before}, ${width} px: ${stood[i]}, ${saving[i]}`);
          });
        };
        await check("Saved", () => save(page.getByRole("textbox", { name: "Title", exact: true }), `${made.title} II`));
        await refuse();
        const adds = async () => {
          await page.getByRole("button", { name: "Add a name", exact: true }).click();
          await save(page.getByRole("textbox", { name: "Other name" }), "The Ferrier");
        };
        // The title waits, refused, while another name is on its way.
        await check("Not saved yet", adds);
        await refuse();
        // Refused again as the page opens anew, the title is kept in a line over the page's words.
        await page.setViewportSize({ width: LAPTOP.width, height: LAPTOP.height });
        await page.reload();
        await editorReady(page);
        await refuse();
        await page.getByRole("button", { name: "Copy my text", exact: true }).waitFor();
        await check("Not saved yet", adds);
      } finally {
        await done(context);
      }
    }
    assert.deepEqual(moved, []);
  });

  test("a DM alone on a slow line is asked and refused nothing, as they type on over texts of their own still on their way (SAY-OPUS-9)", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await editorReady(page);
      // Each request waits here until it is let go.
      const waiting: Array<() => void> = [];
      await page.route("**/properties", async (route) => {
        await new Promise<void>((go) => waiting.push(go));
        await route.continue();
      });
      const answers: number[] = [];
      page.on("response", (response) => void (response.url().endsWith("/properties") && answers.push(response.status())));
      const goes = async () => {
        const [go, before] = [await waitFor("a request", async () => waiting.shift() ?? null), answers.length];
        go();
        await waitFor("its answer", async () => answers.length > before || null);
      };
      for (const [field, name] of [[page.getByRole("textbox", { name: "Title", exact: true }), "Lio"], [page.getByRole("complementary", { name: "Properties" }).getByLabel("Class and level, only the DMs"), "Duelist"]] as const) {
        for (const text of ["One", "Two"]) {
          await field.fill(`${name} ${text}`);
          await field.press("Enter");
        }
        await field.fill(`${name} Three`);
        await goes();
        await field.press("Enter");
        await goes();
        await goes();
      }
      assert.deepEqual([answers, await w.stored()], [[200, 200, 200, 200, 200, 200], { title: "Lio Three", class: "Duelist Three" }]);
      await says(page, "Saved");
      assert.equal(await page.getByRole("group", { name: ANY }).count(), 0);
    } finally {
      await done(context);
    }
  });

  test("a DM who loads the page again with a save on its way, and types on before that one is stored, is asked nothing about their own text (SAY-OPUS-10)", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await editorReady(page);
      const waiting: Array<() => void> = [];
      await page.route("**/properties", async (route) => {
        await new Promise<void>((go) => waiting.push(go));
        // The one from before the page was loaded again has no page left to answer.
        await route.continue().catch(() => undefined);
      });
      const [title, field] = [page.getByRole("textbox", { name: "Title", exact: true }), page.getByRole("complementary", { name: "Properties" }).getByLabel("Class and level, only the DMs")];
      const types = async (text: string) => {
        await title.fill(`Lio ${text}`);
        await title.press("Enter");
        await field.fill(`Duelist ${text}`);
        await field.press("Enter");
      };
      const goes = async () => (await waitFor("a request", () => waiting.shift()))();
      await types("Two");
      await waitFor("a request", () => waiting.shift());
      // As a save, beside the title's. Until Enter's own write the copy holds the text as a draft, which goes again only once the title is stored.
      await waitFor("the save in the device's copy", () =>
        page.evaluate(() => Object.entries((globalThis as unknown as { localStorage: Record<string, string> }).localStorage).some(([key, copy]) => key.startsWith("hoard.draft.") && JSON.stringify((JSON.parse(copy) as { edits: { props: object | null } }).edits.props).includes("Duelist Two"))),
      );
      await page.reload();
      // The device sends both again, and the page still shows what stood before them.
      const again = await waitFor("a request", () => waiting.shift());
      assert.deepEqual([await title.inputValue(), await field.inputValue()], ["Lio Vell", "Duelist 3"]);
      await types("Three");
      again();
      await waitFor("the device's stored", async () => (await w.stored()).class === "Duelist Two" || null);
      await goes();
      await goes();
      await waitFor("both stored", async () => JSON.stringify(await w.stored()) === JSON.stringify({ title: "Lio Three", class: "Duelist Three" }) || null);
      await says(page, "Saved");
      assert.equal(await page.getByRole("group", { name: ANY }).count(), 0);
    } finally {
      await done(context);
    }
  });

  test("a save whose answer never comes is given up after 30 seconds, so the one behind it goes, and then it goes again (WYS-SOL-13)", async () => {
    const w = await shared(LAPTOP);
    const { context, page } = await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm);
    try {
      await editorReady(page);
      // The page's clock stands from here, so its 30 seconds pass only as they are said to.
      await page.clock.install();
      await page.clock.pauseAt(Date.now() + 10_000);
      let sent = 0;
      await page.route("**/properties", async (route) => {
        if (++sent > 1) await route.continue();
      });
      await page.getByRole("complementary", { name: "Properties" }).getByLabel("Class and level, only the DMs").fill("Duelist Two");
      await page.keyboard.press("Enter");
      // Its 30 seconds begin as it goes, which can be a moment after the key.
      await waitFor("the first request", () => sent === 1);
      await page.getByRole("textbox", { name: "Title", exact: true }).fill("Lio Two");
      await page.keyboard.press("Enter");
      await page.clock.fastForward(29_000);
      await says(page, "Saving…");
      assert.deepEqual([sent, await w.stored()], [1, { title: "Lio Vell", class: "Duelist 3" }]);
      await page.clock.fastForward(1_000);
      await waitFor("both stored", async () => JSON.stringify(await w.stored()) === JSON.stringify({ title: "Lio Two", class: "Duelist Two" }) || null);
      await says(page, "Saved");
      assert.equal(sent, 3);
    } finally {
      await done(context);
    }
  });

  test("a DM alone on two devices is asked only over what they shared on the other one while they typed", async () => {
    const w = await shared(LAPTOP);
    const [one, two] = [await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm), await open(LAPTOP, `/c/${w.id}/pages/${w.lio.id}`, w.dm)];
    const parts = ({ page }: { page: Page }) => ({
      title: page.getByRole("textbox", { name: "Title", exact: true }),
      field: page.getByRole("complementary", { name: "Properties" }).getByLabel(/^Class and level, (only the DMs|shared with)/),
      question: page.getByRole("group", { name: ANY }),
    });
    try {
      await editorReady(one.page);
      await editorReady(two.page);
      const [a, b] = [parts(one), parts(two)];
      const types = async (on: typeof a, title: string, value: string) => {
        await on.title.fill(title);
        await on.title.press("Enter");
        await on.field.fill(value);
        await on.field.press("Enter");
        await waitFor(`${title} stored`, async () => JSON.stringify(await w.stored()) === JSON.stringify({ title, class: value }) || null);
      };
      await types(a, "Lio the First", "Duelist 4");
      // The person comes back to the second one, which reads the page again.
      await comesBack(two.page);
      await types(b, "Lio the Second", "Duelist 5");
      // Shared on the first as the person comes back to it, whose next text is typed for them.
      await w.setFor(w.dm, "title", "party");
      await w.setFor(w.dm, "class", "party");
      await comesBack(one.page);
      await types(a, "Lio the Third", "Duelist 6");
      await comesBack(two.page);
      await types(b, "Lio the Fourth", "Duelist 7");
      assert.deepEqual([await a.question.count(), await b.question.count()], [0, 0]);
      // Typed here while they share it there.
      await w.setFor(w.dm, "class", "dms");
      await comesBack(two.page);
      await b.field.fill("Duelist 8");
      await w.setFor(w.dm, "class", "party");
      await b.field.press("Enter");
      await b.question.waitFor();
      await b.question.getByRole("button", { name: "Save for the party too", exact: true }).click();
      await waitFor("the value stored", async () => (await w.stored()).class === "Duelist 8" || null);
    } finally {
      await done(one.context);
      await done(two.context);
    }
  });
});

test("no page broke the Content Security Policy or logged an error", () => {
  assert.deepEqual(seenViolations, []);
  // The body drawn without the editor shows because its test stops the editor's chunk, which the app logs.
  const errors = consoles.flatMap((c) => c.errors).filter((e) => !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED|503|Failed to fetch dynamically imported module: \S+\/assets\/PageEditor-/.test(e));
  assert.deepEqual(errors, []);
});
