import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, longCampaignName, newCampaign } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, homeStep, launchChrome, SHOT_DIR, Shots, sleep, startServer, stopClock, tapTwice, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Pages in the browser as far as commit 2 builds them
 * (docs/design/m3-pages.md, sections 5.1 to 5.3, 5.9 and 8, and section
 * 12's Flows end to end and Narrow screens rows for these screens): a DM
 * makes pages from Day one and New page, sets the title, Status and Other
 * names, changes a page's type after its confirm words, and finds each in
 * the index's counts and the type's list. A Player makes an only-me page
 * the DM never sees, and a Viewer sees nothing. An open page and list
 * follow a demotion, a promotion, an archive and a reopen, and start again
 * when **Show more** meets a row they can no longer read. The page's saves
 * go one at a time, keep newer typing, build each on the last, send a
 * revert and a name once, show a pick before its answer, never let an
 * older answer show, send nothing after a sign-out, still go when the page
 * closes, wait for that when it opens again, store nothing after a sign-in
 * in another tab, which stops the whole campaign and clears what a page, a
 * list, New page and the index showed, and keep drafts across a role change
 * that keeps the page writable. The page's client state is
 * checked in full by client/lib/pageState.prop.test.ts. Every screen is checked at
 * 320, 360, 390 and 768 px, and the page at 1,280 px with the panel at the
 * right, with an 80-character title and campaign name, failing on anything
 * that overflows sideways, a breadcrumb cut past its least, and a target
 * under 44 px on a phone.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = { width: number; height: number; phone: boolean };
const PHONE = WIDTHS[2];
const LAPTOP: Size = { width: 1280, height: 800, phone: false };

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

// The session tests sign up three accounts at a time, which together pass the sign-up limit for one address.
beforeEach(async () => {
  await clearLoopbackLimits();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  return { context, page };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `m3b-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/**
 * Waits for the editor. Until its chunk arrives the body is the read-only
 * drawing, a region of the same name that the editor's replaces
 * (docs/design/m3-pages.md, D-261202-35), so a box read across that swap
 * comes back null. Every measure of the body waits for this first.
 */
async function editorShown(page: Page): Promise<void> {
  await page.getByRole("textbox", { name: "Page text" }).waitFor();
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: ReturnType<Page["getByRole"]>): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** The tab shown again, which makes the shell ask for its campaign, and an open page or list read itself again. */
async function shownAgain(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { dispatchEvent(event: Event): boolean } }).document.dispatchEvent(new Event("visibilitychange")));
}

/**
 * Holds `method` requests to `url` until `release`: the first only
 * (`first`) or every one (`all`), each answered by the server when it was
 * sent and the answer held, or the first held before the server sees it
 * (`unsent`). The rest go through. `sent` settles once the first has
 * reached the server, or for `unsent` the route, and fails after 15
 * seconds without it, so a request the page never sends fails the test
 * rather than hanging it.
 */
async function hold(page: Page, url: string | ((url: URL) => boolean), method: "GET" | "POST", which: "first" | "all" | "unsent"): Promise<{ sent: Promise<void>; release: () => void }> {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const sent = new Promise<void>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error(`no ${method} request to the held route came`)), 15_000);
    reached = () => {
      clearTimeout(late);
      resolve();
    };
  });
  // A hold whose request never comes fails only the test that waits on it.
  sent.catch(() => {});
  let first = true;
  await page.route(url, async (route) => {
    if ((!first && which !== "all") || route.request().method() !== method) return route.fallback();
    first = false;
    if (which === "unsent") {
      reached();
      await held;
      return route.fulfill({ response: await route.fetch() });
    }
    const response = await route.fetch();
    reached();
    await held;
    await route.fulfill({ response });
  });
  return { sent, release };
}

/** A route of a page called with the account's cookie, as another tab would. */
/** The ID of the session `account`'s cookie is, which every page request names (D-261202-34). */
async function sessionOf(account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function call(account: TestAccount, path: string, body: unknown): Promise<Response> {
  return fetch(`${server.origin}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) }, body: JSON.stringify(body) });
}

/** The page's stored title and fields, read as the owner. */
async function storedPage(id: string): Promise<{ title: string; type: string; fields: Record<string, unknown> | null } | undefined> {
  return (await db.query<{ title: string; type: string; fields: Record<string, unknown> | null }>("select p.title, p.type, (select jsonb_object_agg(key, value) from page_fields f where f.page_id = p.id) as fields from pages p where p.id = $1", [id])).rows[0];
}

/** Waits until the page's stored state passes `ok`. */
async function waitForStored(id: string, ok: (page: Awaited<ReturnType<typeof storedPage>>) => boolean): Promise<void> {
  await waitFor("the page's stored state", async () => ok(await storedPage(id)) || null);
}

const TAKEN_OVER = "Another sign-in took over this device, so this page stopped. Reload to carry on.";

/**
 * Another tab of the same browser signs out and in as `as`, which changes
 * the cookie every tab sends. That tab tells this one nothing, as one of an
 * older version would: a tab of this version hears another tab's sign-out
 * at once and leaves the page (e2e/copies.e2e.ts), so what these tests
 * check is the server's `409 session_changed`, which stays for a tab that
 * cannot hear.
 */
async function signInElsewhere(context: BrowserContext, as: TestAccount): Promise<void> {
  const cookie = (await context.cookies(server.origin)).find((c) => c.name === "hoard")?.value;
  if (cookie !== undefined) {
    const res = await fetch(`${server.origin}/api/session`, { method: "DELETE", headers: { origin: server.origin, cookie: `hoard=${cookie}` } });
    if (!res.ok) throw new Error(`sign-out answered ${res.status}`);
  }
  await useSession(context, server, { cookie: await signInCookie(server, as) });
}

/** A page made through the route with the account's cookie. */
async function newPage(account: TestAccount, campaignId: string, type: string, title: string): Promise<PageAnswer> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/pages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(account) },
    body: JSON.stringify({ type, title }),
  });
  if (res.status !== 201) throw new Error(`a new page answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { page: PageAnswer }).page;
}

/**
 * Signs Bree out from the account menu once the page's copy on this device
 * holds the title not yet saved, `title`. While copies exist the sign-out
 * step asks first, and **Sign out anyway** deletes them before the server
 * hears (docs/design/m3-pages.md, section 5.6). Waiting for the copy makes
 * the step certain, where it once depended on whether the copy's write,
 * 300 ms after an edit or as a kept write goes, landed before the tap
 * (M3D-OWNER-3).
 */
async function signOutDeletingCopy(page: Page, title: string): Promise<void> {
  await waitFor("the copy of the edits not yet saved", () =>
    page.evaluate((title) => {
      const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
      return Object.keys(storage).some((key) => key.startsWith("hoard.draft.") && (JSON.parse(storage.getItem(key) ?? "null") as { edits?: { props?: { title?: string } | null } | null } | null)?.edits?.props?.title === title) || null;
    }, title),
  );
  await page.getByRole("button", { name: "Account: Bree" }).tap();
  await page.getByRole("button", { name: "Sign out" }).tap();
  await page.getByText("Signing out deletes them from this device.").waitFor();
  await page.getByRole("button", { name: "Sign out anyway" }).tap();
}

describe("a DM's pages, end to end", () => {
  for (const size of [PHONE, LAPTOP])
    test(`once both steps are done as a DM's Home opens, the pages changed last stand in their place, and a step done while it is open leaves them there until the next visit, at ${size.width} px (D-261225-23)`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, player.email, "player");
      const { context, page } = await open(size, `/c/${campaign.id}`, dm);
      try {
        const steps = page.getByRole("heading", { name: "Two steps to your first session" });
        const list = page.getByRole("region", { name: "Last changed" });
        const rows = async () => (await list.getByRole("listitem").allInnerTexts()).map((words) => words.replaceAll("\n", " | "));
        await page.getByText("1 of 2 done").waitFor();
        await page.getByLabel("Name", { exact: true }).fill("Maren Vosk");
        await press(size, page.getByRole("button", { name: "Add page" }));
        await page.getByText("2 of 2 done").waitFor();
        await page.getByText("Maren Vosk is added.").waitFor();
        assert.equal(await list.count(), 0, "the steps stay until the next visit");

        const reads: string[] = [];
        page.on("request", (req) => new URL(req.url()).pathname === `/api/campaigns/${campaign.id}/pages` && reads.push(new URL(req.url()).search));
        await press(size, page.getByRole("link", { name: "Open", exact: true }));
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        const home = async () => {
          if (size.phone) await page.getByRole("button", { name: "Menu" }).tap();
          await press(size, page.getByRole("link", { name: "Home", exact: true }));
        };
        await home();
        await list.getByRole("link", { name: /Maren Vosk/ }).waitFor();
        assert.deepEqual(await rows(), ["Maren Vosk | Only you | Person | Changed just now"]);
        assert.equal(await steps.count(), 0);
        await page.getByRole("heading", { name: "Who sees what" }).waitFor();
        assert.deepEqual(reads, ["?sort=changed&limit=8"], "one read of the list at a visit");

        // Eight of every type together, the newest first, and none from the trash.
        const made = [["place", "The Docks"], ["quest", "Find the sunk bell"], ["faction", "The Lantern Guild"], ["item", "A compass"], ["lore", "The Tide"], ["character", "Corin Ashdown"], ["session", "Low water"], ["handout", "A letter"], ["person", "Old Tam"]] as const;
        for (const [i, [type, title]] of made.entries()) {
          const { id } = await newPage(dm, campaign.id, type, title);
          await db.query("update pages set updated_at = now() - $2 * interval '1 day', trashed_at = case when $3 then now() end where id = $1", [id, i + 2, title === "A compass"]);
        }
        await db.query("update pages set audience = 'party' where campaign_id = $1 and title = 'The Docks'", [campaign.id]);
        await shownAgain(page);
        await list.getByRole("link", { name: /The Docks/ }).waitFor();
        assert.deepEqual((await rows()).map((row) => row.replace(/ \| Changed.*/, "")), ["Maren Vosk | Only you | Person", "The Docks | Place", "Find the sunk bell | Only you | Quest", "The Lantern Guild | Only you | Faction", "The Tide | Only you | Lore", "Corin Ashdown | Only you | Character", "Low water | Only you | Session", "A letter | Only you | Handout"]);
        assert.match((await rows())[1]!, /Changed 2 days ago$/);
        // On a phone it has a line of its own in every row here, so their room can be held while they load.
        const stand = await list.getByRole("listitem").evaluateAll((items) =>
          (items as unknown as Array<{ getBoundingClientRect(): { left: number; top: number; height: number }; querySelectorAll(s: string): Iterable<{ textContent: string; children: { length: number }; getBoundingClientRect(): { left: number; top: number } }> }>).map((item) => {
            const row = item.getBoundingClientRect();
            const changed = [...item.querySelectorAll("span")].find((el) => el.children.length === 0 && el.textContent.startsWith("Changed "))!.getBoundingClientRect();
            return [row.height, changed.left - row.left, changed.top - row.top];
          }),
        );
        assert.equal(new Set(stand.map((at) => (size.phone ? at : at.slice(0, 1)).join())).size, 1, `every row alike: ${JSON.stringify(stand)}`);
        // Their room is held while they load, so what stands under them stays.
        const tall = (await list.boundingBox())!.height;
        let answer = () => {};
        const waits = new Promise<void>((resolve) => (answer = resolve));
        const read = (url: URL) => url.pathname === `/api/campaigns/${campaign.id}/pages`;
        await page.route(read, async (route) => (await waits, await route.continue()));
        await page.reload();
        await list.getByText("Loading…", { exact: true }).waitFor();
        assert.equal((await list.boundingBox())!.height, tall);
        answer();
        await page.unrouteAll({ behavior: "wait" });
        await list.getByRole("link", { name: /The Docks/ }).waitFor();
        assert.equal((await list.boundingBox())!.height, tall);
        await layoutOk(page, size, "home-last-changed");
        await press(size, list.getByRole("link", { name: /The Docks/ }));
        await page.waitForURL(/\/pages\/[0-9a-f-]{36}$/);
        await home();
        await press(size, page.getByRole("link", { name: "New page", exact: true }));
        await page.getByRole("button", { name: "Create page" }).waitFor();

        // Nobody adds a page to an archived campaign, and its DM still reads what changed last.
        await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
        await page.goto(`${server.origin}/c/${campaign.id}`);
        await list.getByRole("link", { name: /The Docks/ }).waitFor();
        assert.equal(await page.getByRole("link", { name: "New page", exact: true }).count(), 0);
      } finally {
        await context.close();
      }
    });

  test("a type's list names its pages in 16 px, and on a phone says when each changed after its Status, so that eight rows fit", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    for (const name of ["Old Tam", "Hesper Vane", "Reeve Finch", "Sabine Korr", "Tobben Lusk", "Maren Vosk", "Ilse Corrow", "Ferryman Doole"]) {
      const { id } = await newPage(dm, campaign.id, "person", name);
      await db.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"alive\"')", [campaign.id, id]);
      await db.query("update pages set audience = 'party', updated_at = now() - interval '2 hours' where id = $1", [id]);
    }
    for (const size of [PHONE, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/people`, dm);
      try {
        const rows = page.getByRole("main").getByRole("listitem");
        await rows.nth(7).waitFor();
        const read = await rows.evaluateAll((items) =>
          (items as unknown as Array<{ getBoundingClientRect(): { bottom: number }; querySelectorAll(s: string): Iterable<object & { textContent: string; children: { length: number }; getBoundingClientRect(): { top: number } }> }>).map((item) => {
            const parts = [...item.querySelectorAll("span")].filter((el) => el.children.length === 0 && el.textContent !== "");
            const top = (starts: RegExp) => Math.round(parts.find((el) => starts.test(el.textContent))!.getBoundingClientRect().top);
            return { bottom: item.getBoundingClientRect().bottom, size: (globalThis as unknown as { getComputedStyle(el: object): { fontSize: string } }).getComputedStyle(parts[0]!).fontSize, level: top(/^Changed /) - top(/^Alive/) };
          }),
        );
        assert.deepEqual([...new Set(read.map((row) => row.size))], ["16px"]);
        if (size === PHONE) {
          assert.ok(read.every((row) => Math.abs(row.level) <= 1), `after the Status, on its line: ${JSON.stringify(read)}`);
          assert.ok(read.at(-1)!.bottom <= size.height, `eight rows fit: ${JSON.stringify(read)}`);
        }
        await layoutOk(page, size, "people-eight");
      } finally {
        await context.close();
      }
    }
  });

  test("Day one's step 2 adds a page, which opens with its panel, takes a title, a Status and Other names, changes type after its words, and shows in its list", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(PHONE, `/c/${campaign.id}`, dm);
    try {
      await page.getByText("0 of 2 done").waitFor();
      const { step, line } = homeStep(page, 2);
      assert.equal(await line.getAttribute("aria-expanded"), "false", "only the next step is open");
      await line.tap();
      await page.getByText("Only you see a new page. Share it from the box under its title when the party should read it.").waitFor();
      await page.getByRole("button", { name: "Add page" }).tap();
      await page.locator("#day-one-name-error").getByText("Give the page a name.").waitFor();
      // Opened anew, without the refusal, whose line goes with the next try.
      await page.reload();
      await line.tap();
      await page.getByLabel("Name", { exact: true }).fill("Maren Vosk");
      const add = page.getByRole("button", { name: "Add page" });
      const before = await add.boundingBox();
      await add.tap();
      await page.getByText("Maren Vosk is added.").waitFor();
      await page.getByText("1 of 2 done").waitFor();
      await line.getByText("Done", { exact: true }).waitFor();
      assert.equal(await line.getAttribute("aria-expanded"), "true", "a step that gets done stays open");
      assert.deepEqual(await add.boundingBox(), before, "nothing moved under the tap");
      assert.equal(await step.getByText("1 page", { exact: true }).count(), 0, "what came of it waits for the next visit");
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "People 1 page", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("link", { name: "Open", exact: true }).tap();
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), "Maren Vosk");
      assert.match((await page.getByRole("navigation", { name: "Breadcrumb" }).textContent()) ?? "", /^People\s\/\sMaren Vosk$/, "a phone's trail starts at the page's section, which leaves room for its name");
      await page.getByRole("button", { name: "Who sees this page: Only you", exact: true }).waitFor();
      // On a phone the details stand before the body, in one line until that is opened, and the pages that link here after it.
      await editorShown(page);
      const topOf = async (part: Locator) => (await part.boundingBox())!.y;
      const body = page.getByRole("region", { name: "Page text" });
      assert.equal(await page.getByRole("complementary", { name: "Properties" }).count(), 0, "the details are shut");
      assert.ok((await topOf(await detailsOf(page))) < (await topOf(body)), "the details are before the body");
      assert.ok((await topOf(page.getByRole("complementary", { name: "Linked from" }))) > (await topOf(body)), "the pages that link here are after it");
      await layoutOk(page, PHONE, "page");

      // The title saves on Enter, and the breadcrumb follows.
      const title = page.getByRole("textbox", { name: "Title" });
      await title.fill("Maren Vosk the Elder");
      await title.press("Enter");
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Maren Vosk the Elder").waitFor();
      // A Status, then an Other name.
      await (await detailsOf(page)).getByRole("button", { name: "Add Status", exact: true }).tap();
      await page.getByLabel("Status", { exact: true }).selectOption("dead");
      // The Status shows beside the type as its word and its icon, neither struck nor read twice (D-261202-31).
      const header = page.locator("article [data-words]").filter({ hasText: /^Dead$/ });
      await header.waitFor();
      assert.equal(await header.evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { textDecorationLine: string } }).getComputedStyle(el).textDecorationLine), "none");
      assert.equal(await page.locator("article").getByText("Dead, dead").count(), 0, "the header reads the Status once");
      await page.getByRole("button", { name: "Add a name" }).tap();
      await page.getByRole("textbox", { name: "Other name" }).fill("Harbormaster");
      await page.getByRole("textbox", { name: "Other name" }).press("Enter");
      await page.getByRole("button", { name: "Remove Harbormaster" }).waitFor();
      // The name shows at once, and its field closes once the server has it.
      await page.getByRole("textbox", { name: "Other name" }).waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent), "Add a name", "the focus goes to what adds the next one");
      const stored = (await db.query<{ title: string; fields: Record<string, unknown> }>("select p.title, (select jsonb_object_agg(key, value) from page_fields f where f.page_id = p.id) as fields from pages p where p.campaign_id = $1", [campaign.id])).rows[0];
      assert.deepEqual(stored, { title: "Maren Vosk the Elder", fields: { status: "dead", other_names: ["Harbormaster"] } });
      await layoutOk(page, PHONE, "page-filled");

      // Change type asks first when fields would go.
      await page.getByRole("button", { name: "Page actions" }).tap();
      await page.getByLabel("Change type", { exact: true }).selectOption("place");
      await page.getByText("Make Maren Vosk the Elder a Place? Status doesn't belong to a Place, so it's removed.").waitFor();
      await layoutOk(page, PHONE, "change-type");
      await page.getByRole("button", { name: "Change type" }).tap();
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Places").waitFor();
      assert.equal(await page.getByRole("button", { name: "Remove Harbormaster" }).count(), 1, "Other names stay");
      // The index's counts follow the page to its new type before any move.
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Places 1 page", exact: true }).waitFor();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "People 0 pages", exact: true }).waitFor();
      await page.keyboard.press("Escape");

      // The list shows it with its first Other name.
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Places", exact: true }).tap();
      await page.getByRole("heading", { level: 1, name: "Places" }).waitFor();
      await page.getByRole("main").getByText("1 page", { exact: true }).waitFor();
      await page.getByText("also Harbormaster").waitFor();
      await layoutOk(page, PHONE, "places-list");
      // One order of two, in one frame.
      const order = page.getByRole("radiogroup", { name: "Order" });
      assert.deepEqual(await order.getByRole("radio", { checked: true }).allTextContents(), ["Name"]);
      const changed = page.waitForResponse((res) => new URL(res.url()).searchParams.get("sort") === "changed");
      await order.getByRole("radio", { name: "Last changed" }).tap();
      assert.equal((await changed).status(), 200);
      assert.deepEqual(await order.getByRole("radio", { checked: true }).allTextContents(), ["Last changed"]);
      await page.getByText("also Harbormaster").waitFor();
    } finally {
      await context.close();
    }
  });

  test("New page from a list starts at its type, refuses a bad name in Appendix G's words, and a Dead page's name is struck through in the list", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    await db.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"')", [campaign.id, mira.id]);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/people`, dm);
    try {
      const row = page.getByRole("link", { name: /Mira Vell, dead/ });
      await row.waitFor();
      assert.equal(await row.getByText("Mira Vell", { exact: true }).evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { textDecorationLine: string } }).getComputedStyle(el).textDecorationLine), "line-through");
      await page.getByRole("link", { name: "New person" }).tap();
      await page.getByRole("heading", { level: 1, name: "New page" }).waitFor();
      const path = page.getByRole("navigation", { name: "Breadcrumb" });
      assert.match((await path.textContent()) ?? "", /^People\s\/\sNew page$/);
      await path.getByRole("link", { name: "People", exact: true }).waitFor();
      assert.equal(await page.getByLabel("Type").inputValue(), "person");
      await page.getByText("Only you see a new page.", { exact: true }).waitFor();
      await layoutOk(page, PHONE, "new-page");
      await page.getByLabel("Name", { exact: true }).fill("x".repeat(81));
      await page.getByRole("button", { name: "Create page" }).tap();
      await page.locator("#title-error").getByText("Use at most 80 characters.").waitFor();
      await page.getByLabel("Name", { exact: true }).fill("Saltmere");
      await page.getByLabel("Type").selectOption("place");
      await page.getByRole("button", { name: "Create page" }).tap();
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), "Saltmere");
      assert.match((await page.getByRole("navigation", { name: "Breadcrumb" }).textContent()) ?? "", /Places\s\/\sSaltmere$/);
    } finally {
      await context.close();
    }
  });
});

describe("the breadcrumb", () => {
  test("Cancel on New page and New campaign takes the browser's own step back to where the person came from, or goes to the list where the tab showed nothing before", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const forms = [
      { from: `/c/${campaign.id}/people`, opener: "New person", form: `/c/${campaign.id}/pages/new?type=person`, create: "Create page", otherwise: `/c/${campaign.id}/people` },
      { from: "/campaigns", opener: "New campaign", form: "/campaigns/new", create: "Create campaign", otherwise: "/campaigns" },
    ];
    for (const size of [PHONE, LAPTOP]) {
      for (const { from, opener, form, create, otherwise } of forms) {
        const { context, page } = await open(size, from, dm);
        const steps = () => page.evaluate(() => (globalThis as unknown as { history: { length: number } }).history.length);
        const name = page.getByLabel("Name", { exact: true });
        const cancel = page.getByRole("button", { name: "Cancel", exact: true });
        try {
          await press(size, page.getByRole("link", { name: opener, exact: true }));
          await page.waitForURL(server.origin + form);
          await name.fill("Mira Vell");
          await page.getByRole("button", { name: create }).waitFor();
          await layoutOk(page, size, `cancel-${opener.split(" ")[1]}`);
          const before = await steps();
          await press(size, cancel);
          await page.waitForURL(server.origin + from);
          assert.equal(await steps(), before, "a step back, not one more");
          // The browser's Forward finds the form there, with nothing typed.
          await page.goForward();
          await page.waitForURL(server.origin + form);
          assert.equal(await name.inputValue(), "");

          await page.goto("about:blank");
          const alone = await context.newPage();
          await alone.goto(server.origin + form);
          await press(size, alone.getByRole("button", { name: "Cancel", exact: true }));
          await alone.waitForURL(server.origin + otherwise);
        } finally {
          await context.close();
        }
      }
    }
  });

  test("a page made after Cancel leaves the person where they went", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/people`, dm);
    try {
      await page.getByRole("link", { name: "New person", exact: true }).tap();
      await page.getByLabel("Name", { exact: true }).fill("Mira Vell");
      const create = await hold(page, `${server.origin}/api/campaigns/${campaign.id}/pages`, "POST", "first");
      await page.getByRole("button", { name: "Create page" }).tap();
      await create.sent;
      await page.getByRole("button", { name: "Cancel", exact: true }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/people`);
      const answered = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith(`/api/campaigns/${campaign.id}/pages`));
      create.release();
      await answered;
      await sleep(300);
      assert.equal(new URL(page.url()).pathname, `/c/${campaign.id}/people`);
      assert.equal((await db.query("select 1 from pages where campaign_id = $1", [campaign.id])).rowCount, 1, "the page is made");
    } finally {
      await context.close();
    }
  });

  test("an answer that comes between Cancel and the page it goes back to opens nothing, says nothing and takes no focus, and a press in between sends nothing, on New page and New campaign", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    type Held = { history: { go(by?: number): void }; History: { prototype: { go(by?: number): void } }; goesBack?: () => void; document: { activeElement: { textContent: string } | null } };
    for (const { from, opener, form, create, sends } of [
      { from: `/c/${campaign.id}/people`, opener: "New person", form: `/c/${campaign.id}/pages/new?type=person`, create: "Create page", sends: `/api/campaigns/${campaign.id}/pages` },
      { from: "/campaigns", opener: "New campaign", form: "/campaigns/new", create: "Create campaign", sends: "/api/campaigns" },
    ]) {
      for (const answer of ["made", "refused", "nothing sent before Cancel"] as const) {
        const { context, page } = await open(PHONE, from, dm);
        try {
          await page.getByRole("link", { name: opener, exact: true }).tap();
          await page.waitForURL(server.origin + form);
          const name = page.getByLabel("Name", { exact: true });
          await name.fill("Mira Vell");
          let release = () => {};
          const held = new Promise<void>((go) => (release = go));
          let sent = () => {};
          const asked = new Promise<void>((go) => (sent = go));
          let requests = 0;
          await page.route(server.origin + sends, async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            requests++;
            sent();
            await held;
            await (answer === "made" ? route.continue() : route.fulfill({ status: 500, json: { error: "internal" } }));
          });
          const makes = page.getByRole("button", { name: create });
          const cancel = page.getByRole("button", { name: "Cancel", exact: true });
          const late = answer === "nothing sent before Cancel";
          if (!late) {
            await makes.tap();
            await asked;
          }
          // The browser's step back waits, as it does on a slow device.
          await page.evaluate(() => {
            const w = globalThis as unknown as Held;
            w.history.go = (by) => (w.goesBack = () => w.History.prototype.go.call(w.history, by));
          });
          await cancel.tap();
          await waitFor("the step back asked for", () => page.evaluate(() => (globalThis as unknown as Held).goesBack !== undefined || null));
          const card = page.locator("form");
          const before = [await card.innerText(), await page.evaluate(() => (globalThis as unknown as Held).document.activeElement?.textContent)];
          if (late) {
            // The form is left, so neither its button nor Enter in its field sends anything.
            await sleep(600);
            await makes.tap();
            await name.press("Enter");
            await cancel.focus();
          } else {
            const answered = page.waitForResponse((res) => res.request().method() === "POST" && res.url() === server.origin + sends);
            release();
            await answered;
          }
          await sleep(300);
          assert.equal(requests, late ? 0 : 1, `${create}, ${answer}`);
          assert.equal(page.url(), server.origin + form, `${create}, ${answer}: still on the way back`);
          assert.deepEqual([await card.innerText(), await page.evaluate(() => (globalThis as unknown as Held).document.activeElement?.textContent)], before, `${create}, ${answer}`);
          await page.evaluate(() => (globalThis as unknown as Held).goesBack!());
          await page.waitForURL(server.origin + from);
          await sleep(300);
          assert.equal(page.url(), server.origin + from, `${create}, ${answer}`);
        } finally {
          await context.close();
        }
      }
    }
  });

  test("on a phone a page still loading shows none, so its first crumb never turns from where you are into the way back (SPACING-OPUS-7)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/people`, dm);
    try {
      const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
      const words = async () => ((await crumbs.textContent()) ?? "").replaceAll("\u00a0", " ");
      const opened = page.getByRole("textbox", { name: "Title" });
      await crumbs.getByText("People").waitFor();
      assert.equal(await words(), "People", "a phone leaves the campaign out, whose home is in Menu");
      // From its list, and then opened by its address.
      for (const go of [() => page.getByRole("link", { name: /Mira Vell/ }).tap(), () => page.reload()]) {
        const read = await hold(page, (url) => url.pathname === `/api/campaigns/${campaign.id}/pages/${mira.id}`, "GET", "first");
        try {
          await go();
          await read.sent;
          await page.getByRole("button", { name: "Menu" }).waitFor();
          assert.equal(await words(), "", "while the page loads");
        } finally {
          read.release();
        }
        await opened.waitFor();
        await crumbs.getByText("Mira Vell").waitFor();
        assert.equal(await words(), "People / Mira Vell");
      }
      // The way back, and the page's own name, which goes nowhere.
      assert.deepEqual(await crumbs.getByRole("link").allTextContents(), ["People"]);
      assert.equal(await crumbs.locator('[aria-current="page"]').textContent(), "Mira Vell");
      assert.equal(await page.getByRole("article").getByRole("link", { name: "Person", exact: true }).count(), 0, "the type under the title is a word");
      await crumbs.getByRole("link", { name: "People" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/people`);
      await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
    } finally {
      await context.close();
    }
  });
});

describe("audiences", () => {
  test("a Player's page is only theirs: the DM never sees it, and a Viewer reads nothing shared", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const viewer = await signedUpAccount(server, { email: newAddress("viewer"), displayName: "Dara" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    await addMember(campaign.id, viewer.email, "viewer");
    await newPage(dm, campaign.id, "person", "Mira Vell");
    const mine = await newPage(player, campaign.id, "character", "Corin's notes");
    const playing = await open(PHONE, `/c/${campaign.id}/pages/${mine.id}`, player);
    const dming = await open(LAPTOP, `/c/${campaign.id}/pages/${mine.id}`, dm);
    const viewing = await open(PHONE, `/c/${campaign.id}/people`, viewer);
    try {
      await (await detailsOf(playing.page)).getByText("Only you see this page. Not even the DM sees it.").waitFor();
      await playing.page.getByText("Only me", { exact: true }).first().waitFor();
      await layoutOk(playing.page, PHONE, "only-me-page");
      await dming.page.getByText("This page isn't available. It may have been deleted.").waitFor();
      assert.equal(await dming.page.getByRole("link", { name: "Characters 0 pages", exact: true }).count(), 1, "the DM counts no character");
      assert.equal(await dming.page.getByRole("link", { name: "People 1 page", exact: true }).count(), 1);
      await viewing.page.getByText("Nothing in this section is shared with you yet.", { exact: true }).waitFor();
      assert.equal(await viewing.page.getByRole("link", { name: "New person" }).count(), 0, "a Viewer makes nothing");
      await layoutOk(viewing.page, PHONE, "viewer-list");
    } finally {
      await playing.context.close();
      await dming.context.close();
      await viewing.context.close();
    }
  });
});

describe("an open page and list follow the campaign", () => {
  test("a demotion drops an open page and list at once, a read from before it never brings them back, and a promotion, an archive and a reopen redraw them", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("dm"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const mira = await newPage(dm, campaign.id, "person", "Mira Vell");
    const setRole = (role: string) => db.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, dm.email, role]);
    const setArchived = (archived: boolean) => db.query("update campaigns set archived_at = case when $2 then now() end where id = $1", [campaign.id, archived]);
    const reading = await open(PHONE, `/c/${campaign.id}/pages/${mira.id}`, dm);
    const listing = await open(PHONE, `/c/${campaign.id}/people`, dm);
    const { page } = reading;
    const list = listing.page;
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      await list.getByRole("link", { name: /Mira Vell/ }).waitFor();

      // A read sent before the demotion and every read after it held: the campaign's answer alone drops the page at once.
      const reads = await hold(page, `${server.origin}/api/campaigns/${campaign.id}/pages/${mira.id}`, "GET", "all");
      await shownAgain(page);
      await reads.sent;
      await setRole("player");
      await shownAgain(page);
      await page.getByText("Loading the page…").waitFor();
      assert.equal(await title.count(), 0);
      assert.equal(await page.getByRole("main").getByText("Mira Vell").count(), 0, "nothing of the DM page stays");
      reads.release();
      await page.getByText("This page isn't available. It may have been deleted.").waitFor();
      await page.waitForTimeout(300);
      assert.equal(await title.count(), 0, "the read from before the demotion never shows");
      await page.unrouteAll({ behavior: "wait" });
      const rows = await hold(list, (url) => url.pathname === `/api/campaigns/${campaign.id}/pages` && url.searchParams.get("type") === "person", "GET", "all");
      await shownAgain(list);
      await list.getByRole("link", { name: /Mira Vell/ }).waitFor({ state: "detached" });
      rows.release();
      await list.getByRole("link", { name: "New person" }).waitFor();
      await list.unrouteAll({ behavior: "wait" });

      // A promotion shows both again.
      await setRole("dm");
      await shownAgain(page);
      await title.waitFor();
      assert.equal(await title.inputValue(), "Mira Vell");
      await shownAgain(list);
      await list.getByRole("link", { name: /Mira Vell/ }).waitFor();

      // An archive leaves the page to read only, and a reopen gives its editing back.
      await setArchived(true);
      await shownAgain(page);
      await page.getByRole("heading", { level: 1, name: "Mira Vell" }).waitFor();
      assert.equal(await title.count(), 0);
      // An archived campaign stays readable, so its DM may still preview it, and the menu holds that read alone.
      await page.getByRole("button", { name: "Page actions" }).click();
      await page.getByRole("button", { name: "Preview as", exact: true }).waitFor();
      assert.equal(await page.getByRole("group", { name: "Page actions" }).getByRole("button").count(), 1);
      await page.getByRole("button", { name: "Page actions" }).click();
      await shownAgain(list);
      await list.getByRole("link", { name: "New person" }).waitFor({ state: "detached" });
      // An empty section tells nobody to add what no one can (WORDS-OPUS-7).
      await list.goto(`${server.origin}/c/${campaign.id}/factions`);
      await list.getByText("This section has no pages.", { exact: true }).waitFor();
      await list.goto(`${server.origin}/c/${campaign.id}/people`);
      await list.getByRole("link", { name: /Mira Vell/ }).waitFor();
      await setArchived(false);
      await shownAgain(page);
      await title.waitFor();
      await page.getByRole("button", { name: "Page actions" }).waitFor();
      await shownAgain(list);
      await list.getByRole("link", { name: "New person" }).waitFor();

      // A rename elsewhere shows in both when the tab is shown again.
      await db.query("update pages set title = 'Mira Vell the Elder' where id = $1", [mira.id]);
      await shownAgain(page);
      await waitFor("the new title in the field", async () => (await title.inputValue()) === "Mira Vell the Elder" || null);
      await shownAgain(list);
      await list.getByRole("link", { name: /Mira Vell the Elder/ }).waitFor();
    } finally {
      await reading.context.close();
      await listing.context.close();
    }
  });

  test("Show more past a row the list can no longer read starts the list again from the top, in its own words", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await db.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body)
       select gen_random_uuid(), $1, 'person', 'Person ' || lpad(n::text, 3, '0'), '{}', 'dms', (select id from users where email = $2), $3 from generate_series(1, 101) n`,
      [campaign.id, dm.email, JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] })],
    );
    const { context, page } = await open(PHONE, `/c/${campaign.id}/people`, dm);
    try {
      await page.getByRole("link", { name: "Person 100" }).waitFor();
      assert.equal(await page.getByRole("link", { name: "Person 101" }).count(), 0);
      // The last row, the cursor Show more sends, goes for good.
      await db.query("delete from pages where campaign_id = $1 and title = 'Person 100'", [campaign.id]);
      await page.getByRole("button", { name: "Show more" }).tap();
      await page.getByText("This list changed, so it starts again.").waitFor();
      await page.getByRole("link", { name: "Person 101" }).waitFor();
      await page.getByRole("link", { name: "Person 001" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Show more" }).count(), 0, "the 100 left fit");
      await layoutOk(page, PHONE, "list-restarted");
    } finally {
      await context.close();
    }
  });
});

describe("the panel's saves", () => {
  test("saves go one at a time and keep newer typing, a revert is sent, two quick removals and Enter then blur each hold, a pick shows while out, and a read and a save wait on each other", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    await db.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'other_names', '[\"Ash\", \"Birch\"]')", [campaign.id, corin.id]);
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${corin.id}`, dm);
    const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}/properties`;
    const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      const panel = await detailsOf(page);
      const addTo = (label: string) => panel.getByRole("button", { name: `Add ${label}`, exact: true });

      // Typing on while a save is out, then a second submission before the first answer (M3B-ASTRA-01).
      const typing = await hold(page, properties, "POST", "first");
      await addTo("Class and level").click();
      const level = page.getByLabel("Class and level", { exact: true });
      await level.fill("Fighter 2");
      await level.press("Enter");
      await typing.sent;
      await level.pressSequentially(", Rogue 1");
      await level.press("Enter");
      typing.release();
      await waitForStored(corin.id, (p) => p?.fields?.class === "Fighter 2, Rogue 1");
      await page.waitForTimeout(300);
      assert.equal(await level.inputValue(), "Fighter 2, Rogue 1", "the first answer left the newer submission alone");
      await page.unrouteAll({ behavior: "wait" });

      // A revert to the stored value while its save is out is sent, not skipped (M3B-ASTRA-01).
      const reverting = await hold(page, properties, "POST", "first");
      await level.fill("Fighter 3");
      await level.press("Enter");
      await reverting.sent;
      await waitForStored(corin.id, (p) => p?.fields?.class === "Fighter 3");
      await level.fill("Fighter 2, Rogue 1");
      await level.press("Enter");
      reverting.release();
      await waitForStored(corin.id, (p) => p?.fields?.class === "Fighter 2, Rogue 1");
      await page.unrouteAll({ behavior: "wait" });

      // Two removals, the second made while the first is out (M3B-ASTRA-02).
      const removing = await hold(page, properties, "POST", "first");
      await tapTwice(panel.getByRole("button", { name: "Remove Ash" }));
      await removing.sent;
      await tapTwice(panel.getByRole("button", { name: "Remove Birch" }));
      removing.release();
      await panel.getByRole("button", { name: /^Remove / }).first().waitFor({ state: "detached" });
      await waitForStored(corin.id, (p) => p?.fields?.other_names === undefined);
      await page.unrouteAll({ behavior: "wait" });

      // Enter, then a click elsewhere while the name's save is out, adds it once (M3B-ASTRA-08).
      const adding = await hold(page, properties, "POST", "first");
      await panel.getByRole("button", { name: "Add a name" }).click();
      await page.getByRole("textbox", { name: "Other name" }).fill("Elm");
      await page.getByRole("textbox", { name: "Other name" }).press("Enter");
      await adding.sent;
      await title.click();
      adding.release();
      await page.getByRole("textbox", { name: "Other name" }).waitFor({ state: "detached" });
      await page.waitForTimeout(300);
      assert.deepEqual((await storedPage(corin.id))?.fields?.other_names, ["Elm"]);
      await page.unrouteAll({ behavior: "wait" });

      // A Status pick shows while its answer is out (OPUS-14).
      const picking = await hold(page, properties, "POST", "first");
      await addTo("Status").click();
      await page.getByLabel("Status", { exact: true }).selectOption("dead");
      await picking.sent;
      assert.equal(await page.getByLabel("Status", { exact: true }).inputValue(), "dead", "the pick shows before its answer");
      picking.release();
      await waitForStored(corin.id, (p) => p?.fields?.status === "dead");
      await page.unrouteAll({ behavior: "wait" });

      // A read made while a save is out waits for it, so it answers with the save (M3B-ASTRA-07).
      const late = await hold(page, properties, "POST", "unsent");
      await title.fill("Corin Ashworth");
      await title.press("Enter");
      await late.sent;
      await shownAgain(page);
      late.release();
      await waitForStored(corin.id, (p) => p?.title === "Corin Ashworth");
      await crumbs.getByText("Corin Ashworth").waitFor();
      await page.unrouteAll({ behavior: "wait" });

      // A save made while a read is out waits for it, so the older read never answers over the save.
      const stale = await hold(page, `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}`, "GET", "first");
      await shownAgain(page);
      await stale.sent;
      await title.fill("Corin Ashford");
      await title.press("Enter");
      await page.waitForTimeout(300);
      assert.equal((await storedPage(corin.id))?.title, "Corin Ashworth", "the save waits for the read before it");
      stale.release();
      await waitForStored(corin.id, (p) => p?.title === "Corin Ashford");
      await crumbs.getByText("Corin Ashford").waitFor();
      await page.waitForTimeout(300);
      assert.match((await crumbs.textContent()) ?? "", /Corin Ashford$/);
      await page.unrouteAll({ behavior: "wait" });

      // A title saved at a pause keeps the space typed before it, since the save's own answer leaves the draft as typed.
      await title.fill("Corin ");
      await waitForStored(corin.id, (p) => p?.title === "Corin");
      await page.waitForTimeout(300);
      await title.pressSequentially("Vale");
      assert.equal(await title.inputValue(), "Corin Vale");
    } finally {
      await context.close();
    }
  });

  test("a sign-out while a save is out sends nothing more of the page's saves, signed in again as another DM", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("dm"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}/properties`;
    const saves: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url() === properties) saves.push(r.url());
    });
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      const held = await hold(page, properties, "POST", "first");
      await (await detailsOf(page)).getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await page.getByLabel("Class and level", { exact: true }).press("Enter");
      await held.sent;
      // A second save, queued behind the first.
      await title.fill("Corin Vale");
      await title.press("Enter");
      await signOutDeletingCopy(page, "Corin Vale");
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByLabel("Email", { exact: true }).fill(other.email);
      await page.getByLabel("Password", { exact: true }).fill(other.password);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL((url) => url.pathname !== "/signin");
      held.release();
      await page.waitForTimeout(500);
      assert.equal(saves.length, 1, "only the save made before the sign-out went out");
      assert.deepEqual(await storedPage(corin.id), { title: "Corin Ash", type: "character", fields: { class: "Fighter 2" } });
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  });

  test("leaving a page while a save is out still sends it and the save queued behind it, under the same sign-in (D-261202-33)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}/properties`;
    try {
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      const panel = await detailsOf(page);
      const held = await hold(page, properties, "POST", "first");
      await panel.getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await page.getByLabel("Class and level", { exact: true }).press("Enter");
      await held.sent;
      await panel.getByRole("button", { name: "Add Status", exact: true }).tap();
      await page.getByLabel("Status", { exact: true }).selectOption("dead");
      // Away to the type's list while the first save is out and the second waits behind it.
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Characters", exact: true }).tap();
      await page.getByRole("heading", { level: 1, name: "Characters" }).waitFor();
      held.release();
      await waitForStored(corin.id, (p) => p?.fields?.class === "Fighter 2" && p.fields.status === "dead");
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  });

  test("a page left while its save is out reads nothing more of it, even when its saves are refused (D-261202-33)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    const read = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}`;
    const properties = `${read}/properties`;
    const reads: string[] = [];
    const answered: number[] = [];
    let away = false;
    page.on("request", (r) => {
      if (away && r.method() === "GET" && r.url() === read) reads.push(r.url());
    });
    page.on("response", (r) => {
      if (r.request().method() === "POST" && r.url() === properties) answered.push(r.status());
    });
    try {
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      const panel = await detailsOf(page);
      // Held before it reaches the server, so the archive below refuses it.
      const held = await hold(page, properties, "POST", "unsent");
      await panel.getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await page.getByLabel("Class and level", { exact: true }).press("Enter");
      await held.sent;
      await panel.getByRole("button", { name: "Add Status", exact: true }).tap();
      await page.getByLabel("Status", { exact: true }).selectOption("dead");
      away = true;
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Characters", exact: true }).tap();
      await page.getByRole("heading", { level: 1, name: "Characters" }).waitFor();
      // An archived campaign refuses each save, which on an open page would read the page again.
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      held.release();
      await waitFor("both saves' answers", () => answered.length === 2);
      await page.waitForTimeout(500);
      assert.deepEqual(answered, [409, 409]);
      assert.deepEqual(reads, [], "no read of the page once it closed");
      assert.deepEqual(await storedPage(corin.id), { title: "Corin Ash", type: "character", fields: null });
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  });

  test("leaving a page while a save is out, then signing in as another DM, sends nothing more of its saves", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("dm"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}/properties`;
    const saves: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url() === properties) saves.push(r.url());
    });
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      const held = await hold(page, properties, "POST", "first");
      await (await detailsOf(page)).getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await page.getByLabel("Class and level", { exact: true }).press("Enter");
      await held.sent;
      await title.fill("Corin Vale");
      await title.press("Enter");
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Characters", exact: true }).tap();
      await page.getByRole("heading", { level: 1, name: "Characters" }).waitFor();
      await signOutDeletingCopy(page, "Corin Vale");
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByLabel("Email", { exact: true }).fill(other.email);
      await page.getByLabel("Password", { exact: true }).fill(other.password);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL((url) => url.pathname !== "/signin");
      held.release();
      await page.waitForTimeout(500);
      assert.equal(saves.length, 1, "only the save made before the sign-out went out");
      assert.deepEqual(await storedPage(corin.id), { title: "Corin Ash", type: "character", fields: { class: "Fighter 2" } });
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  });

  test("a sign-in as another DM in another tab, while a save is out, stores nothing more of this tab's saves, which says another sign-in took over (D-261202-34)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signedUpAccount(server, { email: newAddress("dm"), displayName: "Esk" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    const properties = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}/properties`;
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      const held = await hold(page, properties, "POST", "first");
      await (await detailsOf(page)).getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await page.getByLabel("Class and level", { exact: true }).press("Enter");
      await held.sent;
      await title.fill("Corin Vale");
      await title.press("Enter");
      await signInElsewhere(context, other);
      held.release();
      await page.getByText(TAKEN_OVER).waitFor();
      assert.deepEqual(await storedPage(corin.id), { title: "Corin Ash", type: "character", fields: { class: "Fighter 2" } });
      await layoutOk(page, PHONE, "session-changed");
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  });

  test("a page reopened while its closed screen still saves waits for it, so the newest title wins, the old save answered before or after the reopen (M3B-ASTRA-16)", async () => {
    for (const answeredFirst of [false, true]) {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
      const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
      const read = `${server.origin}/api/campaigns/${campaign.id}/pages/${corin.id}`;
      const properties = `${read}/properties`;
      let reopened = false;
      let readsWhileHeld = 0;
      let held = true;
      page.on("request", (r) => {
        if (reopened && held && r.method() === "GET" && r.url() === read) readsWhileHeld++;
      });
      try {
        const title = page.getByRole("textbox", { name: "Title" });
        await title.waitFor();
        const first = await hold(page, properties, "POST", "first");
        await (await detailsOf(page)).getByRole("button", { name: "Add Class and level", exact: true }).tap();
        await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
        await page.getByLabel("Class and level", { exact: true }).press("Enter");
        await first.sent;
        await title.fill("Corin Vale");
        await title.press("Enter");
        // In the second order the title is out, held, when the page opens again.
        const second = answeredFirst ? await hold(page, properties, "POST", "first") : null;
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Characters", exact: true }).tap();
        await page.getByRole("heading", { level: 1, name: "Characters" }).waitFor();
        if (second !== null) {
          first.release();
          await second.sent;
        }
        reopened = true;
        await page.getByRole("link", { name: /^Corin/ }).tap();
        await page.getByText("Loading the page…").waitFor();
        await page.waitForTimeout(300);
        assert.equal(readsWhileHeld, 0, "the reopened page read nothing while the closed one's save was out");
        held = false;
        (second ?? first).release();
        await waitFor("the queued title, shown", async () => (await title.count()) > 0 && (await title.inputValue()) === "Corin Vale");
        await title.fill("Corin Brand");
        await title.press("Enter");
        await waitForStored(corin.id, (p) => p?.title === "Corin Brand");
        await page.waitForTimeout(300);
        assert.deepEqual(await storedPage(corin.id), { title: "Corin Brand", type: "character", fields: { class: "Fighter 2" } }, "the newest title wins");
        assert.equal(await title.inputValue(), "Corin Brand");
        await page.unrouteAll({ behavior: "wait" });
      } finally {
        await context.close();
      }
    }
  });

  test("a sign-in as another Player in another tab clears an open page and list of what they read, so a page only the first could read leaves the screen (M3B-ASTRA-18, M3B-SEC-11)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("player"), displayName: "Dana" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "player");
    const vault = await newPage(corin, campaign.id, "lore", "The Hidden Vault");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${vault.id}`, corin);
    const list = await context.newPage();
    await list.goto(`${server.origin}/c/${campaign.id}/lore`);
    try {
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      await list.getByRole("link", { name: /The Hidden Vault/ }).waitFor();
      await signInElsewhere(context, dana);
      // Each tab reads again when it is shown again, which the server refuses for the session it began under.
      for (const tab of [page, list]) {
        await tab.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
        await tab.getByText(TAKEN_OVER).waitFor();
        await tab.getByRole("button", { name: "Reload" }).waitFor();
        assert.ok(!(await tab.content()).includes("The Hidden Vault"), "the page only Corin reads left the screen, breadcrumb included");
      }
    } finally {
      await context.close();
    }
  });

  test("New page opened directly takes its session as it opens, so a sign-in again in another tab before Create page stops it and makes nothing (M3B-ASTRA-19)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/new?type=person`, dm);
    try {
      await page.getByRole("heading", { level: 1, name: "New page" }).waitFor();
      await page.getByLabel("Name", { exact: true }).fill("Mira Vell");
      await signInElsewhere(context, dm);
      await page.getByRole("button", { name: "Create page" }).tap();
      await page.getByText(TAKEN_OVER).waitFor();
      await page.getByRole("button", { name: "Reload" }).waitFor();
      // Had it asked at Create page, it would have taken the new sign-in's session, of the same account, and made it.
      assert.equal((await db.query("select 1 from pages where campaign_id = $1", [campaign.id])).rowCount, 0, "no page was made");
    } finally {
      await context.close();
    }
  });

  test("a list whose older refresh answers session_changed while a newer one is held, then fails, stops in both orders, and the campaign with it (M3B-ASTRA-18, M3B-SEC-11)", async () => {
    for (const olderFirst of [true, false]) {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const corin = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
      const dana = await signedUpAccount(server, { email: newAddress("player"), displayName: "Dana" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      await addMember(campaign.id, corin.email, "player");
      await addMember(campaign.id, dana.email, "player");
      await newPage(corin, campaign.id, "lore", "The Hidden Vault");
      const { context } = await open(LAPTOP, "/campaigns", corin);
      const list = await context.newPage();
      try {
        await list.goto(`${server.origin}/c/${campaign.id}/lore`);
        await list.getByRole("link", { name: /The Hidden Vault/ }).waitFor();
        await list.getByRole("navigation", { name: "Campaign" }).waitFor();
        const listPath = `/api/campaigns/${campaign.id}/pages`;
        const held: Array<{ answer: () => Promise<void>; fail: () => Promise<void> }> = [];
        await list.route(
          (url) => url.pathname === listPath,
          async (route) => {
            const response = await route.fetch();
            held.push({ answer: () => route.fulfill({ response }), fail: () => route.abort("internetdisconnected") });
          },
        );
        await signInElsewhere(context, dana);
        // Two refreshes, as two returns to the tab: the older is answered 409, the newer fails as a lost connection.
        for (const n of [1, 2]) {
          await list.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
          await waitFor(`refresh ${n} held`, () => held.length >= n);
        }
        const [older, newer] = held;
        if (olderFirst) {
          await older!.answer();
          await newer!.fail();
        } else {
          await newer!.fail();
          await older!.answer();
        }
        await list.getByText(TAKEN_OVER).waitFor();
        await list.getByRole("button", { name: "Reload" }).waitFor();
        assert.ok(!(await list.content()).includes("The Hidden Vault"), "the list's rows left the screen");
        assert.equal(await list.getByRole("navigation", { name: "Campaign" }).count(), 0, "the index and its counts left the screen");
        await list.unrouteAll({ behavior: "ignoreErrors" });
      } finally {
        await context.close();
      }
    }
  });

  test("a save refused as session_changed stops the whole campaign, its index and counts too, with no campaign read between (M3B-SEC-12)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("player"), displayName: "Dana" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, corin.email, "player");
    await addMember(campaign.id, dana.email, "player");
    const vault = await newPage(corin, campaign.id, "lore", "The Hidden Vault");
    // At 1,280 px the index and its counts stand beside the page.
    const { context, page } = await open(LAPTOP, `/c/${campaign.id}/pages/${vault.id}`, corin);
    let campaignReads = 0;
    let switched = false;
    page.on("request", (r) => {
      if (switched && r.method() === "GET" && new URL(r.url()).pathname === `/api/campaigns/${campaign.id}`) campaignReads++;
    });
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();
      await page.getByRole("navigation", { name: "Campaign" }).getByText("Lore").waitFor();
      switched = true;
      await signInElsewhere(context, dana);
      await title.fill("The Hidden Vault of Corin");
      await title.press("Enter");
      await page.getByText(TAKEN_OVER).waitFor();
      await page.getByRole("button", { name: "Reload" }).waitFor();
      assert.equal(campaignReads, 0, "no campaign read came between the switch and the stop");
      const html = await page.content();
      assert.ok(!html.includes("The Hidden Vault"), "the page left the screen");
      assert.ok(!html.includes("Lanterns of Vel"), "the campaign's name left the screen");
      assert.equal(await page.getByRole("navigation", { name: "Campaign" }).count(), 0, "the index and its counts left the screen");
      assert.equal((await storedPage(vault.id))?.title, "The Hidden Vault");
      await layoutOk(page, LAPTOP, "session-taken-over");
    } finally {
      await context.close();
    }
  });

  test("New page and Day one's Add page, whose first ask for their session fails, open only on Try again, bound to this tab's session, so a sign-in again in another tab meanwhile still stops them (M3B-SEC-13)", async () => {
    for (const form of ["New page", "Day one"] as const) {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      // A page of its own, without the console watch, since the failed ask logs the browser's own error.
      const context = await browser.newContext({ viewport: { width: PHONE.width, height: PHONE.height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await useSession(context, server, dm);
      const page = await context.newPage();
      // The app's own load asks first, then the page the form is on, or the form itself as it opens, asks for its session.
      let accountReads = 0;
      let down = true;
      await page.route(
        (url) => url.pathname === "/api/account",
        (route) => (route.request().method() === "GET" && ++accountReads > 1 && down ? route.abort("internetdisconnected") : route.fallback()),
      );
      try {
        await page.goto(`${server.origin}${form === "New page" ? `/c/${campaign.id}/pages/new?type=person` : `/c/${campaign.id}`}`);
        if (form === "Day one") await homeStep(page, 2).line.tap();
        await page.getByRole("button", { name: "Try again" }).waitFor();
        assert.equal(await page.getByLabel("Name", { exact: true }).count(), 0, `${form} takes no typing before its session is bound`);
        await signInElsewhere(context, dm);
        down = false;
        await page.getByRole("button", { name: "Try again" }).tap();
        await page.getByLabel("Name", { exact: true }).fill("Mira Vell");
        await page.getByRole("button", { name: form === "New page" ? "Create page" : "Add page" }).tap();
        await page.getByText(TAKEN_OVER).waitFor();
        await page.getByRole("button", { name: "Reload" }).waitFor();
        assert.equal((await db.query("select 1 from pages where campaign_id = $1", [campaign.id])).rowCount, 0, `${form} made no page under the other sign-in's session`);
        await page.unrouteAll({ behavior: "ignoreErrors" });
      } finally {
        await context.close();
      }
    }
  });

  test("New page and Day one's Add page whose session ask is answered 401 sign this tab out, and a late 401 after a newer sign-in in the tab signs nothing out (M3B-ASTRA-21)", async () => {
    for (const form of ["New page", "Day one"] as const) {
      for (const late of [false, true]) {
        const dm = await signedUpAccount(server, { displayName: "Bree" });
        const campaign = await newCampaign(server, dm, "Lanterns of Vel");
        // A page of its own, without the console watch, since the refused ask logs the browser's own line.
        const context = await browser.newContext({ viewport: { width: PHONE.width, height: PHONE.height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await useSession(context, server, dm);
        const page = await context.newPage();
        // The app's own load asks first, then the page the form is on, or the form itself as it opens, asks for its session, answered 401, at once or after a new sign-in.
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let accountReads = 0;
        await page.route(
          (url) => url.pathname === "/api/account",
          async (route) => {
            if (route.request().method() !== "GET" || ++accountReads < 2 || (late && accountReads > 2)) return route.fallback();
            if (late) await held;
            await route.fulfill({ status: 401, json: { error: "no_session" } });
          },
        );
        try {
          await page.goto(`${server.origin}${form === "New page" ? `/c/${campaign.id}/pages/new?type=person` : `/c/${campaign.id}`}`);
          if (form === "Day one") await homeStep(page, 2).line.tap();
          if (!late) {
            await page.waitForURL((url) => url.pathname === "/signin");
          } else {
            await waitFor("the form's ask", () => accountReads >= 2);
            await page.getByRole("button", { name: "Account: Bree" }).tap();
            await page.getByRole("button", { name: "Sign out" }).tap();
            await page.waitForURL((url) => url.pathname === "/signin");
            await page.getByLabel("Email", { exact: true }).fill(dm.email);
            await page.getByLabel("Password", { exact: true }).fill(dm.password);
            await page.getByRole("button", { name: "Sign in" }).tap();
            await page.waitForURL((url) => url.pathname !== "/signin");
            release();
            await page.waitForTimeout(500);
            assert.notEqual(new URL(page.url()).pathname, "/signin", `${form}'s late 401 signed the newer sign-in out`);
            await page.getByRole("button", { name: "Account: Bree" }).waitFor();
          }
          await page.unrouteAll({ behavior: "ignoreErrors" });
        } finally {
          release();
          await context.close();
        }
      }
    }
  });

  test("New page opened from a list, with this sign-in's session already kept, never says it is loading (OPUS-24)", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/people`, dm);
    try {
      await page.getByText("No people yet.", { exact: false }).waitFor();
      // Any moment the form says "Loading…" between the tap and the form is marked, however short.
      await page.evaluate(`(() => {
        window.sawLoading = false;
        new MutationObserver(() => {
          if (document.querySelector("main")?.textContent?.includes("Loading…")) window.sawLoading = true;
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
      })()`);
      await page.getByRole("link", { name: "New person" }).tap();
      await page.getByLabel("Name", { exact: true }).waitFor();
      assert.equal(await page.evaluate("window.sawLoading"), false, "New page said it was loading");
    } finally {
      await context.close();
    }
  });

  test("a field another tab's Change type took away says so in Appendix G's words where the DM looks, with the text to copy or discard, and the panel redraws as the new type", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const corin = await newPage(dm, campaign.id, "character", "Corin Ash");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    try {
      const panel = await detailsOf(page);
      await panel.getByText("Class and level", { exact: true }).waitFor();
      const moved = await call(dm, `/api/campaigns/${campaign.id}/pages/${corin.id}/type`, { type: "lore" });
      assert.equal(moved.status, 200);
      await panel.getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Fighter 2");
      await page.getByLabel("Class and level", { exact: true }).press("Enter");
      const gone = page.getByText("Class and level isn't part of a Lore page any more, so your change to it wasn't saved. It's kept on this device.", { exact: true });
      await gone.waitFor();
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Lore").waitFor();
      assert.equal(await panel.getByText("Class and level", { exact: true }).count(), 0, "the panel is the Lore page's");
      const copy = page.getByRole("button", { name: "Copy my text", exact: true });
      for (const [what, at] of [["the line", gone], ["Copy my text", copy]] as const) {
        const { y, height } = (await at.boundingBox())!;
        assert.ok(y >= 0 && y + height <= PHONE.height, `${what} is on the screen, from ${y} to ${y + height}`);
      }
      assert.deepEqual(await storedPage(corin.id), { title: "Corin Ash", type: "lore", fields: null });
      await layoutOk(page, PHONE, "field-gone");
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await copy.tap();
      await page.getByText("wasn't saved. It's kept on this device. Your text is copied.", { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => (globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }).navigator.clipboard.readText()), "Fighter 2");
      await page.getByRole("button", { name: "Discard", exact: true }).tap();
      const step = page.getByRole("group", { name: "Discard this change to Class and level? This can't be undone.", exact: true });
      await step.getByRole("button", { name: "Discard", exact: true }).tap();
      await step.waitFor({ state: "detached" });
      assert.equal(await copy.count(), 0, "the line goes with the text");
    } finally {
      await context.close();
    }
  });

  test("a promotion keeps an unsaved title and its pause, and a demotion that keeps the page writable keeps an unsaved field", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const mine = await newPage(player, campaign.id, "character", "Corin's notes");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${mine.id}`, player);
    const setRole = (role: string) => db.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email, role]);
    // What went over the wire, in order: the campaign's answers, and the page's reads.
    const wire: string[] = [];
    page.on("response", (r) => {
      if (r.request().method() === "GET" && r.url() === `${server.origin}/api/campaigns/${campaign.id}`) wire.push("campaign");
    });
    page.on("request", (r) => {
      if (r.method() === "GET" && r.url() === `${server.origin}/api/campaigns/${campaign.id}/pages/${mine.id}`) wire.push("read");
    });
    /** The tab shown again, until the page has asked for itself under the role the campaign's answer brought. */
    const learned = async () => {
      wire.length = 0;
      await shownAgain(page);
      await waitFor("a read after the campaign's answer", () => (wire.includes("campaign") && wire.slice(wire.indexOf("campaign")).includes("read")) || null);
    };
    try {
      const title = page.getByRole("textbox", { name: "Title" });
      await title.waitFor();

      // A promotion while the title waits on its pause (M3B-ASTRA-09).
      await title.fill("Corin's journal");
      await setRole("dm");
      await learned();
      await title.waitFor();
      assert.equal(await title.inputValue(), "Corin's journal");
      await waitForStored(mine.id, (p) => p?.title === "Corin's journal");

      // Back to Player, which still writes its own page, while a field holds unsaved text.
      await (await detailsOf(page)).getByRole("button", { name: "Add Class and level", exact: true }).tap();
      await page.getByLabel("Class and level", { exact: true }).fill("Rogue 1");
      await setRole("player");
      await learned();
      await title.waitFor();
      assert.equal(await page.getByLabel("Class and level", { exact: true }).inputValue(), "Rogue 1");
    } finally {
      await context.close();
    }
  });
});

describe("the bin beside another name", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`asks on its own spot, goes back to a bin on Escape, a tap beside it and after 10 seconds, waits for the keyboard, and gives the focus to the next one, at ${size.width} px`, async () => {
      const dm = await signedUpAccount(server, { displayName: "Bree" });
      const campaign = await newCampaign(server, dm, "Lanterns of Vel");
      const corin = await newPage(dm, campaign.id, "person", "Corin Ash");
      const names = ["Harbormaster", "Ash", "Warden of the Tarn and every bridge over it"];
      assert.equal((await call(dm, `/api/campaigns/${campaign.id}/pages/${corin.id}/properties`, { otherNames: names, otherNamesBase: [] })).status, 200);
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${corin.id}`, dm);
      try {
        const panel = await detailsOf(page);
        const bin = panel.getByRole("button", { name: "Remove Ash from Other names" });
        const asked = bin.filter({ hasText: "Remove?" });
        const row = panel.getByRole("listitem").filter({ hasText: "Ash" });
        const said = panel.getByRole("status").filter({ hasText: "Remove? Tap again to remove Ash." });
        // Playwright scrolls what it taps into view, so the line stands there before it is measured.
        await bin.scrollIntoViewIfNeeded();
        const before = await row.boundingBox();
        // The page's time stands still, so a slow machine makes no double tap of two and lets no question run out.
        await stopClock(page);
        await press(size, bin);
        await page.clock.runFor(400);
        await press(size, bin);
        await asked.waitFor();
        await said.waitFor({ state: "attached" });
        assert.deepEqual(await row.boundingBox(), before, "the line keeps its place and height");
        await layoutOk(page, size, "name-asks");
        await page.keyboard.press("Escape");
        await asked.waitFor({ state: "detached" });
        await press(size, bin);
        await asked.waitFor();
        await page.clock.runFor(600);
        await press(size, panel.getByText("Harbormaster", { exact: true }));
        await asked.waitFor({ state: "detached" });
        await press(size, bin);
        await asked.waitFor();
        await page.clock.runFor(9_000);
        await asked.waitFor();
        await page.clock.runFor(1_100);
        await asked.waitFor({ state: "detached" });
        assert.deepEqual((await storedPage(corin.id))?.fields?.other_names, names, "all three still stored");
        // From the keyboard, the bin that comes in its place has the focus next.
        await bin.focus();
        await page.keyboard.press("Enter");
        await asked.waitFor();
        await page.clock.runFor(60_000);
        await asked.waitFor();
        await page.keyboard.press("Enter");
        await page.clock.resume();
        await waitForStored(corin.id, (p) => JSON.stringify(p?.fields?.other_names) === JSON.stringify([names[0], names[2]]));
        const focused = await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label"));
        assert.equal(focused, `Remove ${names[2]} from Other names`);
      } finally {
        await context.close();
      }
    });
  }
});

describe("Other names across writers", () => {
  // docs/design/m4-audiences.md, section 5.8 (M4-NAMES-BASE).
  test("a name another device added while this screen was open is kept when this one adds its own, and a second change in a row shows the stored list with words", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const corin = await newPage(dm, campaign.id, "person", "Corin Ash");
    const path = `/api/campaigns/${campaign.id}/pages/${corin.id}/properties`;
    /** Another device of the DM's writes `names` over the list stored now. */
    const elsewhere = async (names: string[]) => {
      const now = (await storedPage(corin.id))?.fields?.other_names;
      const res = await call(dm, path, { otherNames: names, otherNamesBase: Array.isArray(now) ? now : [] });
      assert.equal(res.status, 200, await res.text());
    };
    const { context, page } = await open(PHONE, `/c/${campaign.id}/pages/${corin.id}`, dm);
    try {
      const panel = await detailsOf(page);
      await page.getByRole("textbox", { name: "Title" }).waitFor();
      const add = async (name: string) => {
        await panel.getByRole("button", { name: "Add a name" }).tap();
        await page.getByRole("textbox", { name: "Other name" }).fill(name);
        await page.getByRole("textbox", { name: "Other name" }).press("Enter");
      };

      // This screen read no names. Another device adds one, then this screen adds its own: one merge, both kept.
      await elsewhere(["Harbormaster"]);
      await add("Ash");
      await waitForStored(corin.id, (p) => JSON.stringify(p?.fields?.other_names) === JSON.stringify(["Harbormaster", "Ash"]));
      await panel.getByRole("button", { name: "Remove Harbormaster" }).waitFor();
      await panel.getByRole("button", { name: "Remove Ash" }).waitFor();
      await page.getByRole("textbox", { name: "Other name" }).waitFor({ state: "detached" });

      // Another device changes the list before each of this screen's two writes: the second refusal is shown.
      let writes = 0;
      await page.route(server.origin + path, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        writes++;
        if (writes === 1) await elsewhere(["Harbormaster", "Ash", "Velma"]);
        if (writes === 2) await elsewhere(["Harbormaster", "Ash", "Velma", "Wren"]);
        return route.fallback();
      });
      await add("Mira");
      await panel.getByText("Other names changed on another device. Check them, then add yours again.").waitFor();
      await panel.getByRole("button", { name: "Remove Wren" }).waitFor();
      assert.equal(await panel.getByRole("button", { name: "Remove Mira" }).count(), 0, "this screen's name waits for the person");
      assert.equal(writes, 2, "no third write");
      // The name this screen could not save waits on the page, kept on this device, to add again or discard.
      await page.getByText("Adding Mira to Other names wasn't saved. Other names changed on another device. Check them, then add yours again. It's kept on this device.").waitFor();
      assert.deepEqual((await storedPage(corin.id))?.fields?.other_names, ["Harbormaster", "Ash", "Velma", "Wren"]);
      await layoutOk(page, PHONE, "m4-names-changed");
      await page.unrouteAll({ behavior: "wait" });

      // The person adds theirs again, and it is stored.
      await add("Mira");
      await waitForStored(corin.id, (p) => JSON.stringify(p?.fields?.other_names) === JSON.stringify(["Harbormaster", "Ash", "Velma", "Wren", "Mira"]));
      await panel.getByText("Other names changed on another device. Check them, then add yours again.").waitFor({ state: "detached" });
    } finally {
      await context.close();
    }
  });
});

describe("narrow screens", () => {
  test("the page, its list, New page and Day one lay out at every width with an 80-character title, and the panel stands at the right at 1,280 px", async () => {
    const dm = await signedUpAccount(server, { displayName: "B".repeat(40) });
    const campaign = await newCampaign(server, dm, longCampaignName());
    const long = `${"Saltmere of the Drowned Bells ".repeat(3)}`.slice(0, 80);
    const made = await newPage(dm, campaign.id, "person", long);
    // A name with no space to break at, as a pasted address has none.
    const unbroken = "Saltmere".repeat(10);
    await newPage(dm, campaign.id, "person", unbroken);
    await db.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"missing\"'), ($1, $2, 'other_names', '[\"Harbormaster of the Lower Docks\"]')", [campaign.id, made.id]);
    for (const size of [...WIDTHS, LAPTOP]) {
      const { context, page } = await open(size, `/c/${campaign.id}/pages/${made.id}`, dm);
      try {
        await page.getByRole("textbox", { name: "Title" }).waitFor();
        await layoutOk(page, size, "long-page");
        if (size === LAPTOP) {
          await editorShown(page);
          const body = await page.getByRole("region", { name: "Page text" }).boundingBox();
          const panel = await (await detailsOf(page)).boundingBox();
          assert.ok(body && panel && panel.x > body.x + body.width - 1, "the panel stands at the right");
        }
        await press(size, page.getByRole("button", { name: "Page actions" }));
        await page.getByLabel("Change type", { exact: true }).waitFor();
        await layoutOk(page, size, "long-page-actions");
        await page.goto(`${server.origin}/c/${campaign.id}/people`);
        await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
        await page.getByText("also Harbormaster of the Lower Docks").waitFor();
        await layoutOk(page, size, "long-list");
        const [name, row] = [page.getByText(unbroken, { exact: true }), page.getByRole("listitem").filter({ hasText: unbroken })];
        const [nameBox, rowBox] = [(await name.boundingBox())!, (await row.boundingBox())!];
        assert.ok(nameBox.x + nameBox.width <= rowBox.x + rowBox.width, `a name without spaces ends inside its row at ${size.width} px`);
        if (size.phone) assert.ok(await name.evaluate((el) => (el as unknown as { scrollWidth: number; clientWidth: number }).scrollWidth <= (el as unknown as { clientWidth: number }).clientWidth + 1 || (el as unknown as { clientWidth: number }).clientWidth === 0), `and shows whole at ${size.width} px`);
        await page.goto(`${server.origin}/c/${campaign.id}/pages/new?type=person`);
        await page.getByRole("heading", { level: 1, name: "New page" }).waitFor();
        await layoutOk(page, size, "long-new-page");
        await page.goto(`${server.origin}/c/${campaign.id}`);
        await page.getByText("1 of 2 done").waitFor();
        await layoutOk(page, size, "long-day-one");
        await homeStep(page, 2).line.click();
        await page.locator("#day-one-name").waitFor();
        await layoutOk(page, size, "long-day-one-open");
      } finally {
        await context.close();
      }
    }
  });
});

describe("the pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a refused request, such as a page's 404", () => {
    for (const watch of consoles) {
      assert.deepEqual(
        watch.errors.filter((e) => !e.includes("Failed to load resource")),
        [],
      );
      assert.deepEqual(watch.warnings, []);
    }
  });
});
