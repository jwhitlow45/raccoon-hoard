import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Route } from "playwright-core";
import sharp from "sharp";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { asShown, sawOn } from "../server/fixtures/asShown.ts";
import { valueWords } from "../client/lib/valueWords.ts";
import { clearLoopbackLimits, newAddress, PASSWORD, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { addMember, aliasOf, askedOf, detailsOf, newCampaign, newInvite, pickInRow, REVOKE, roleButton } from "./campaigns.ts";
import { DATABASE_URL, draws, E2E_PORT, holdClock, hurried, launchChrome, openLine, pastDoubleTap, ROOT, startServer, waitFor, type Server } from "./harness.ts";

/**
 * A double tap on whatever leads to a red button does nothing
 * (docs/design/ux-pass.md, section 6): a step opens under the button that
 * asks for it, so the second tap closes it again, and a question on its own
 * spot takes no answer in its first half second. Every such button of the
 * app is tapped here, with a finger on a phone and a mouse on a laptop: the
 * red ones are found by their look, so a new one is tapped without being
 * named, and the few that ask without being red are named by their screen.
 *
 * A slow second tap in the same place finds the button that asked too, also
 * where it stands at the window's foot and the page scrolls to show the
 * step. The question has the focus and is in view.
 */

const PHONE = { width: 390, height: 844, phone: true } as const;
const LAPTOP = { width: 1440, height: 900, phone: false } as const;
const NARROW = { width: 360, height: 780, phone: true } as const;
type Size = typeof PHONE | typeof LAPTOP | typeof NARROW;

let server: Server;
let browser: Browser;
let db: pg.Pool;

/** Where the red buttons of each part are tapped. The last test holds it to the parts that ask. */
const ASKS_IN: Record<string, string> = {
  "client/components/AccountMenu.tsx": "the account menu",
  "client/components/MemberList.tsx": "Members",
  "client/components/MoreSee.tsx": "a page, by itself",
  "client/components/Notice.tsx": "Sign up on a signed-in device",
  "client/components/PagesField.tsx": "a page",
  "client/components/PropertiesPanel.tsx": "a page",
  "client/components/SignOutFailed.tsx": "a sign-out that failed",
  "client/components/TrueValues.tsx": "a page",
  "client/editor/PageEditor.tsx": "an unsaved change",
  "client/editor/secretNode.tsx": "a page",
  "client/pages/Account.tsx": "Account",
  "client/pages/CampaignSettings.tsx": "Settings",
  "client/pages/Members.tsx": "Members",
  "client/pages/Trash.tsx": "Trash",
};

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

async function open(size: Size, account: TestAccount, at: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  return { context, page: await goTo(context, at) };
}

async function goTo(context: BrowserContext, at: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(server.origin + at);
  await page.locator("main").first().waitFor();
  return page;
}

const sessions = new Map<string, string>();

async function api<T>(account: TestAccount, method: string, at: string, body?: unknown): Promise<T> {
  let session = sessions.get(account.cookie);
  if (session === undefined) {
    session = ((await (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } })).json()) as { sessionId: string }).sessionId;
    sessions.set(account.cookie, session);
  }
  const res = await fetch(`${server.origin}/api/campaigns/${at}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: session },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${at} answered ${res.status}: ${text}`);
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

const made = async (account: TestAccount, campaign: string, type: string, title: string) => (await api<{ page: PageAnswer }>(account, "POST", `${campaign}/pages`, { type, title })).page.id;

/** Shares a real name or a field's value of a page with one Player, from what a DM's screen would show of it now. */
async function shareItem(account: TestAccount, at: string, reader: string, item: object): Promise<void> {
  const { page } = await api<{ page: PageAnswer }>(account, "GET", at);
  await api(account, "POST", `${at}/audience`, asShown(page, { audience: "chosen", readers: [reader], item }));
}

/** Writes values as another device does whose screen shows whom each is set for now. */
async function writeValues(account: TestAccount, at: string, trueValues: Record<string, unknown>): Promise<void> {
  const { page } = await api<{ page: PageAnswer }>(account, "GET", at);
  await api(account, "POST", `${at}/properties`, { trueValues, saw: sawOn(page) });
}

const accountId = async (account: TestAccount) => (await db.query<{ id: string }>("select id from users where email = $1", [account.email])).rows[0]!.id;

/** The unsaved edits this device keeps, which a discard takes away without asking the server. */
function kept(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const storage = (globalThis as unknown as { localStorage: Storage }).localStorage;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").filter((key) => key.startsWith("hoard.draft."));
    return keys.filter((key) => !(storage.getItem(key) ?? "").includes('"edits":null')).sort();
  });
}

/** A copy of a page's unsaved edits, as another tab of the account would have left it, which this one then hears of. */
async function seedCopy(page: Page, account: TestAccount, campaign: string, pageId: string): Promise<void> {
  const edits = { campaign, title: "Seeded", at: Date.now(), ackRev: 0, pending: null, body: null, newLinks: {}, props: null, kept: [{ key: "status", label: "Status", value: "dead" }], lines: [], stuck: null };
  await page.evaluate(
    ([key, edits]) => {
      const w = globalThis as unknown as { localStorage: Storage; dispatchEvent(event: unknown): boolean; StorageEvent: new (type: string, init: { key: string; newValue: string }) => unknown };
      const newValue = JSON.stringify({ v: 1, holder: "seeded", edits });
      w.localStorage.setItem(key, newValue);
      w.dispatchEvent(new w.StorageEvent("storage", { key, newValue }));
    },
    [`hoard.draft.${await accountId(account)}.${pageId}`, edits] as const,
  );
}

type Point = { x: number; y: number };

/** Taps once at a point of the window, as a finger or a mouse does. */
const tapAt = (page: Page, size: Size, { x, y }: Point) => (size.phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));

async function tapTwice(page: Page, size: Size, { x, y }: Point): Promise<void> {
  if (!size.phone) return page.mouse.dblclick(x, y, { delay: 40 });
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(120);
  await page.touchscreen.tap(x, y);
}

type El = {
  textContent: string | null;
  tagName: string;
  dataset: Record<string, string | undefined>;
  closest(selector: string): El | null;
  contains(other: El | null): boolean;
  getAttribute(name: string): string | null;
  checkVisibility(how: { visibilityProperty: boolean }): boolean;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number; top: number; bottom: number; left: number; right: number };
  querySelectorAll(selector: string): Iterable<El>;
};
type Dom = { document: { activeElement: El | null; elementFromPoint(x: number, y: number): El | null; querySelectorAll(selector: string): Iterable<El> }; innerHeight: number; scrollBy(x: number, y: number): void };

/** The middle of an opener, once it is what a tap there hits. `low` first scrolls it to the window's foot. */
async function middle(opener: Locator, low = false): Promise<Point> {
  await opener.scrollIntoViewIfNeeded();
  if (low)
    await opener.evaluate((el) => {
      const dom = globalThis as unknown as Dom;
      dom.scrollBy(0, (el as unknown as El).getBoundingClientRect().bottom - dom.innerHeight + 12);
    });
  return waitFor("an opener under the pointer", () =>
    opener.evaluate((el) => {
      const [button, dom] = [el as unknown as El, globalThis as unknown as Dom];
      const { x, y, width, height } = button.getBoundingClientRect();
      const at = { x: x + width / 2, y: y + height / 2 };
      return button.contains(dom.document.elementFromPoint(at.x, at.y)) ? at : null;
    }),
  );
}

/** What stands open: its question, whether it is whole in view, its controls that lie at a point, and the empty room it holds under itself though without it nothing to press would come there. */
function openStep(page: Page, at: Point): Promise<{ question: string; inView: boolean; under: string[]; hole: number } | null> {
  return page.evaluate(({ x, y }) => {
    const dom = globalThis as unknown as Dom;
    const question = dom.document.activeElement;
    const step = question?.tagName === "P" ? question.closest('[role="group"]') : null;
    if (question === null || !step) return null;
    const { top, bottom } = question.getBoundingClientRect();
    const under = [...step.querySelectorAll("button, input, select, label, a")].filter((el) => {
      const box = el.getBoundingClientRect();
      return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    });
    const { style } = step as unknown as { style: { marginBottom: string } };
    const held = style.marginBottom;
    style.marginBottom = "";
    const comes = [y - 18, y, y + 18].some((y) => dom.document.elementFromPoint(x, y)?.closest('button, a, input, select, textarea, label, [contenteditable="true"] *'));
    style.marginBottom = held;
    return { question: question.textContent ?? "", inView: top >= 0 && bottom <= dom.innerHeight, under: under.map((el) => el.textContent ?? ""), hole: comes ? 0 : Number.parseFloat(held) || 0 };
  }, at);
}

/**
 * Every opener on the screen that asks first: whatever is red at rest, and
 * what `also` names. Each gets a number of its own, since the red
 * buttons of an open step look the same.
 */
async function openers(page: Page, also: Locator[]): Promise<{ opener: Locator; name: string }[]> {
  for (const [i, more] of also.entries()) await more.evaluate((el, i) => void ((el as unknown as El).dataset.asks = `also-${i}`), i);
  const names = await page.evaluate(() => {
    const dom = globalThis as unknown as Dom;
    // Not the longer words of a button whose words change, which hold its width out of sight.
    const wordsOf = (el: El) => [...el.querySelectorAll("[data-words]")].find((words) => words.checkVisibility({ visibilityProperty: true }))?.textContent;
    const all = [...dom.document.querySelectorAll('[data-kind^="remove"], [data-asks]')].filter((el) => el.checkVisibility({ visibilityProperty: true }) && el.getAttribute("aria-disabled") === null);
    return all.map((el, i) => {
      el.dataset.asks = String(i);
      return el.getAttribute("aria-label") ?? wordsOf(el) ?? el.textContent ?? "";
    });
  });
  return names.map((name, i) => ({ name, opener: page.locator(`[data-asks="${i}"]`) }));
}

/** Taps each opener on the screen twice in a row, then twice slowly at the window's foot. `least` names some that must be there. */
async function nothingDone(page: Page, size: Size, screen: string, least: (string | RegExp)[], also: Locator[] = []): Promise<void> {
  await hurried(page);
  const found = await openers(page, also);
  for (const name of least) assert.ok(found.some((f) => (typeof name === "string" ? f.name === name : name.test(f.name))), `${screen} has ${name}, among ${found.map((f) => f.name).join(", ")}`);
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") sent.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  const url = page.url();
  const copies = await kept(page);
  const unchanged = async (where: string) => {
    assert.deepEqual([sent, page.url(), await kept(page)], [[], url, copies], `${where} does nothing`);
  };
  for (const { opener, name } of found) {
    const where = `${screen} at ${size.width} px, ${name}`;
    const asksInAStep = (await opener.getAttribute("aria-expanded")) !== null;
    const isOpen = async () => (asksInAStep ? (await opener.getAttribute("aria-expanded")) === "true" : /\?$/.test((await opener.innerText()).trim()));
    const shut = async () => {
      if (await isOpen()) {
        if (asksInAStep) await opener.press("Enter");
        else await page.keyboard.press("Escape");
        await waitFor(`${where} at rest`, async () => !(await isOpen()) || null);
      }
      // What the step moved as it went takes no tap for a moment, as a double tap's second.
      await page.waitForTimeout(600);
    };
    await tapTwice(page, size, await middle(opener));
    await page.waitForTimeout(700);
    await unchanged(`a double tap on ${where}`);
    assert.equal(await opener.count(), 1, `${where} is still there`);
    if (!asksInAStep) {
      assert.ok(await isOpen(), `${where} asks, and a second tap this soon is no answer`);
      await shut();
      continue;
    }
    await shut();
    const at = await middle(opener, true);
    await tapAt(page, size, at);
    await waitFor(`${where} open`, async () => (await isOpen()) || null);
    await page.waitForTimeout(600);
    const step = await openStep(page, at);
    assert.ok(step !== null && step.question !== "", `${where}: the question has the focus`);
    assert.ok(step.inView, `${where}: "${step.question}" is in view`);
    assert.deepEqual(step.under, [], `${where}: nothing of the step lies where the tap was`);
    assert.equal(step.hole, 0, `${where}: no empty room under the step that holds nothing away (WORDS-FABLE-20)`);
    await tapAt(page, size, at);
    await page.waitForTimeout(100);
    await unchanged(`a slow second tap on ${where}`);
    await shut();
  }
}

/** A DM's campaign with a page that holds one of everything that asks, and one with a value only the DM sees. */
async function world() {
  await clearLoopbackLimits();
  const [dm, bree, corin] = [await signedUpAccount(server, { displayName: "Wren" }), await signedUpAccount(server, { email: newAddress("bree"), displayName: "Bree" }), await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" })];
  const id = (await newCampaign(server, dm, "Lanterns of Vel")).id;
  await addMember(id, bree.email, "player");
  await addMember(id, corin.email, "player");
  const reader = await accountId(bree);
  const person = await made(dm, id, "person", "Marrow, who keeps the ferry");
  const [docks, den] = [await made(dm, id, "place", "The Docks"), await made(dm, id, "place", "The den")];
  const factions = [await made(dm, id, "faction", "The Lamplighters"), await made(dm, id, "faction", "The Tide")];
  const secret = randomUUID();
  await api(dm, "POST", `${id}/pages/${person}/audience`, { audience: "party" });
  await api(dm, "POST", `${id}/pages/${person}/properties`, {
    fields: { status: "alive", location: [{ pageId: docks }], factions: factions.map((pageId) => ({ pageId })) },
    otherNames: ["Old Marrow", "The ferryman's son"],
    otherNamesBase: [],
    alias: "The Ferrywarden",
    trueValues: { status: "dead", location: [{ pageId: den }] },
  });
  for (const item of [{ kind: "title" }, { kind: "field", key: "status" }, { kind: "field", key: "location" }]) await shareItem(dm, `${id}/pages/${person}`, reader, item);
  await api(dm, "POST", `${id}/pages/${person}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "secret", attrs: { id: secret }, content: [{ type: "paragraph", content: [{ type: "text", text: "Marrow sold the bells." }] }] }] }, newLinks: {} });
  const plain = await made(dm, id, "person", "Odo");
  await api(dm, "POST", `${id}/pages/${plain}/properties`, { trueValues: { status: "dead" } });
  await api(dm, "DELETE", `${id}/pages/${await made(dm, id, "lore", "The drowned bells")}`);
  return { dm, bree, corin, id, person, plain, notes: await made(dm, id, "lore", "Notes") };
}

const editorOf = (page: Page) => page.getByRole("textbox", { name: "Page text" });
const editorReady = (page: Page) => page.getByRole("button", { name: "Add text", exact: true }).waitFor();
const savesFail = (page: Page) => page.route("**/body", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));

async function typed(page: Page, words: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.type(words);
}

describe("a double tap on what asks", () => {
  for (const size of [PHONE, LAPTOP]) {
    test(`does nothing on Settings, Account, Members and Trash, at ${size.width} px`, async () => {
      const w = await world();
      // Before the invite, since a removal ends the invites its member could come back by.
      await api(w.dm, "DELETE", `${w.id}/members/${await accountId(w.corin)}`);
      await newInvite(server, w.dm, w.id);
      const { context, page } = await open(size, w.dm, `/c/${w.id}/settings`);
      try {
        await page.getByRole("button", { name: "Delete campaign", exact: true }).waitFor();
        await nothingDone(page, size, "Settings", ["Leave campaign", "Delete campaign"]);
        const account = await goTo(context, "/account");
        await account.getByRole("button", { name: "Delete account", exact: true }).waitFor();
        await nothingDone(account, size, "Account", ["Delete account"]);
        const members = await goTo(context, `/c/${w.id}/members`);
        await members.getByRole("button", { name: REVOKE }).waitFor();
        await members.getByRole("button", { name: "Delete now", exact: true }).waitFor();
        await nothingDone(members, size, "Members", ["Delete now", REVOKE]);
        const trash = await goTo(context, `/c/${w.id}/trash`);
        await trash.getByRole("button", { name: "Delete now", exact: true }).waitFor();
        await nothingDone(trash, size, "Trash", ["Delete now"]);
      } finally {
        await context.close();
      }
    });

    test(`does nothing on a page's alias, lists and secret, at ${size.width} px`, async () => {
      const w = await world();
      const { context, page } = await open(size, w.dm, `/c/${w.id}/pages/${w.person}`);
      try {
        await editorReady(page);
        await page.getByRole("button", { name: "Delete secret", exact: true }).waitFor();
        await aliasOf(page);
        await detailsOf(page);
        // A page a field names has a cross, which asks without red.
        const crosses = await page.getByRole("button", { name: /^Remove .+ from (?!Other names)/ }).all();
        await nothingDone(page, size, "a page", ["Remove alias", /^Remove The Tide from/, /^Remove Old Marrow/, "Delete secret"], crosses);
      } finally {
        await context.close();
      }
    });

    test(`does nothing on a sign-out and a discard with unsaved edits on the device, at ${size.width} px`, async () => {
      const w = await world();
      const { context, page } = await open(size, w.dm, `/c/${w.id}`);
      try {
        // The page takes the sign-in it finds first, and drops the copies of any other.
        await page.waitForFunction(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch") !== null);
        await seedCopy(page, w.dm, w.id, w.notes);
        await page.getByRole("button", { name: "Account: Wren" }).click();
        const signOut = page.getByRole("button", { name: "Sign out", exact: true });
        await waitFor("Sign out to ask", async () => (await signOut.getAttribute("aria-expanded")) !== null || null);
        await nothingDone(page, size, "the account menu", ["Sign out"], [signOut]);
        const signUp = await goTo(context, "/signup");
        const leave = signUp.getByRole("main").getByRole("button", { name: "Sign out", exact: true });
        await waitFor("the notice to ask", async () => (await leave.getAttribute("aria-expanded")) !== null || null);
        await nothingDone(signUp, size, "Sign up on a signed-in device", ["Sign out"], [leave]);
        const notes = await goTo(context, `/c/${w.id}/pages/${w.notes}`);
        await notes.getByRole("button", { name: "Discard", exact: true }).waitFor();
        await nothingDone(notes, size, "an unsaved change", ["Discard"]);
      } finally {
        await context.close();
      }
    });

    test(`does nothing on a member's unsaved text after they lost the right to write, at ${size.width} px`, async () => {
      const w = await world();
      const own = await made(w.bree, w.id, "lore", "Bree's notes");
      const { context, page } = await open(size, w.bree, `/c/${w.id}/pages/${own}`);
      try {
        await editorReady(page);
        await savesFail(page);
        await typed(page, "Before the change.");
        await waitFor("the copy", async () => (await kept(page)).length === 1 || null);
        await db.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [w.id, await accountId(w.bree)]);
        await page.unrouteAll({ behavior: "wait" });
        await page.reload();
        await page.getByRole("button", { name: "Discard my changes", exact: true }).waitFor();
        await nothingDone(page, size, "an unsaved change", ["Discard my changes"]);
      } finally {
        await context.close();
      }
    });

    test(`does nothing on a page that changed somewhere else, or is written in another tab, at ${size.width} px`, async () => {
      const w = await world();
      const { context, page } = await open(size, w.dm, `/c/${w.id}/pages/${w.notes}`);
      try {
        await editorReady(page);
        // The other tab's device refuses the copy, so it can't hand its typing over.
        await page.evaluate(() => {
          const { prototype } = (globalThis as unknown as { Storage: { prototype: { setItem(key: string, value: string): void } } }).Storage;
          const real = prototype.setItem;
          prototype.setItem = function (key, value) {
            if (key.startsWith("hoard.draft.") && !value.includes('"edits":null')) throw new Error("This device is full.");
            real.call(this, key, value);
          };
        });
        await savesFail(page);
        await typed(page, "Not on the device.");
        const second = await goTo(context, `/c/${w.id}/pages/${w.notes}`);
        await second.getByRole("button", { name: "Edit here", exact: true }).click();
        await second.getByRole("button", { name: "Discard and edit here", exact: true }).waitFor();
        await nothingDone(second, size, "an unsaved change", ["Discard and edit here"]);
        await Promise.all([second.close(), page.close()]);

        const late = await goTo(context, `/c/${w.id}/pages/${w.plain}`);
        await editorReady(late);
        await context.setOffline(true);
        await typed(late, "Mine, offline.");
        await waitFor("the copy", async () => (await kept(late)).length === 1 || null);
        await db.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [w.plain, JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Theirs." }] }] })]);
        await context.setOffline(false);
        await late.getByRole("button", { name: "Use the newer page", exact: true }).waitFor({ timeout: 20_000 });
        await nothingDone(late, size, "an unsaved change", ["Use the newer page"]);
      } finally {
        await context.close();
      }
    });

    test(`does nothing on the banner of a sign-out that failed, at ${size.width} px`, async () => {
      const w = await world();
      const { context, page } = await open(size, w.dm, "/account");
      try {
        // A password change that answers only after this device signed out, whose next sign-out gets no answer.
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let reached = () => {};
        const out = new Promise<void>((resolve) => (reached = resolve));
        await page.route("**/api/account/password", async (route) => {
          const request = route.request();
          const headers = Object.fromEntries(Object.entries(await request.allHeaders()).filter(([name]) => !name.startsWith(":") && name !== "host" && name !== "content-length"));
          const res = await fetch(request.url(), { method: request.method(), headers, body: request.postDataBuffer() ?? undefined });
          const body = Buffer.from(await res.arrayBuffer());
          const answer = Object.fromEntries([...res.headers].filter(([name]) => !["content-encoding", "content-length", "transfer-encoding"].includes(name)));
          reached();
          await held;
          await route.fulfill({ status: res.status, headers: answer, body });
        });
        const password = page.getByRole("region", { name: "Password" });
        await openLine(password);
        await password.getByLabel("Current password").fill(PASSWORD);
        await password.getByLabel("New password").fill(`${PASSWORD}-again`);
        await password.getByRole("button", { name: "Change password" }).click();
        await out;
        // Late enough that the token the change replaced no longer signs the session out (D-261129-40).
        await db.query("update auth_sessions s set rotated_at = now() - interval '3 minutes' from users u where u.id = s.user_id and u.email = $1", [w.dm.email]);
        await page.getByRole("button", { name: "Account: Wren" }).click();
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await page.waitForURL(`${server.origin}/signin`);
        await page.getByRole("link", { name: "Forgot password?" }).click();
        await page.getByRole("heading", { level: 1, name: "Forgot password" }).waitFor();
        await page.route("**/api/session", (route: Route) => (route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback()));
        release();
        const banner = page.getByRole("region", { name: "Still signed in" });
        await banner.waitFor();
        await seedCopy(page, w.dm, w.id, w.notes);
        const signOut = banner.getByRole("button", { name: "Sign out", exact: true });
        await waitFor("the banner to ask", async () => (await signOut.getAttribute("aria-expanded")) !== null || null);
        await nothingDone(page, size, "a sign-out that failed", ["Sign out"], [signOut]);
      } finally {
        await context.close();
      }
    });
  }

  test("is tapped in every part of the app that asks", async () => {
    const files = (await readdir(path.join(ROOT, "client"), { recursive: true })).filter((file) => file.endsWith(".tsx"));
    const asking: string[] = [];
    for (const file of files) {
      if (["AskStep.tsx", "AskTwice.tsx", "SignOutStep.tsx", "controlSamples.tsx"].includes(path.basename(file))) continue;
      if (/<(?:AskStep|AskTwice\w+|SignOutStep)\b/.test(await readFile(path.join(ROOT, "client", file), "utf8"))) asking.push(path.join("client", file));
    }
    assert.deepEqual(asking.sort(), Object.keys(ASKS_IN).sort());
  });
});

/** Holds what the page sends that `matches`, until the test lets it go. */
async function holds(page: Page, method: string, matches: RegExp): Promise<{ held: Route[]; letGo(): Promise<void> }> {
  const held: Route[] = [];
  let open = false;
  await page.route(matches, async (route) => {
    if (open || route.request().method() !== method) return route.fallback();
    held.push(route);
  });
  return {
    held,
    letGo: async () => {
      open = true;
      for (const route of held) await route.continue();
    },
  };
}

describe("a question about one thing", () => {
  test("goes as another page takes the place of the one it asked about, so its answer never removes that one", async () => {
    const w = await world();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/pages/${w.person}`);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      const step = panel.getByRole("group", { name: valueWords.removeValueStep });
      const change = panel.getByRole("button", { name: /^Change Location, shared with/ });
      await change.click();
      await panel.getByRole("button", { name: /^None, which empties Location, shared with/ }).click();
      await step.waitFor();
      await change.click();
      await step.waitFor({ state: "detached", timeout: 3000 });
      const field = panel.getByRole("combobox", { name: /^Location, shared with/ });
      await field.fill("The Docks");
      await panel.getByRole("option", { name: /The Docks/ }).first().waitFor();
      await field.press("Enter");
      // The Docks is the page-wide Location too.
      await panel.getByRole("link", { name: "The Docks" }).nth(1).waitFor();
      assert.equal(await step.count(), 0);
    } finally {
      await context.close();
    }
  });
});

describe("a question that another device takes away", () => {
  const onAnotherDevice = async (page: Page, w: Awaited<ReturnType<typeof world>>, trueValues: Record<string, unknown>) => {
    await writeValues(w.dm, `${w.id}/pages/${w.person}`, trueValues);
    await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
  };
  const focused = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } } }).document.activeElement.getAttribute("aria-label") ?? "");

  test("leaves the focus on what would ask it again, or on what fills the field once nothing is in it", async () => {
    const w = await world();
    const [watch, reeds] = await Promise.all([made(w.dm, w.id, "faction", "The Harbor Watch"), made(w.dm, w.id, "faction", "The Reeds")]);
    const factions = { kind: "field", key: "factions" };
    await api(w.dm, "POST", `${w.id}/pages/${w.person}/properties`, { trueValues: { factions: [{ pageId: watch }] } });
    await shareItem(w.dm, `${w.id}/pages/${w.person}`, await accountId(w.bree), factions);
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/pages/${w.person}`);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      const step = panel.getByRole("group", { name: valueWords.removeValueStep });
      const gone = async (left: RegExp) => {
        await step.waitFor({ state: "detached" });
        await waitFor(`the focus on ${left}`, async () => left.test(await focused(page)) || null);
      };

      // One page's cross asks, and another device puts another page there.
      await panel.getByRole("button", { name: /^Remove The Harbor Watch from Factions/ }).click();
      await step.waitFor();
      await onAnotherDevice(page, w, { factions: [{ pageId: reeds }] });
      await gone(/^Remove The Reeds from Factions, shared with/);

      // It asks, and another device puts in as many as the field can hold, which leaves no Add.
      const more = await Promise.all(["The Ferrymen", "The Lamplighters", "The Tide Wardens", "The Gulls"].map((title) => made(w.dm, w.id, "faction", title)));
      const all = [reeds, ...more].map((pageId) => ({ pageId }));
      await panel.getByRole("button", { name: /^Remove The Reeds from Factions/ }).click();
      await step.waitFor();
      await onAnotherDevice(page, w, { factions: all });
      await gone(/^Remove The Reeds from Factions, shared with/);
      // Nor is there one once the last page that fits is picked here.
      await onAnotherDevice(page, w, { factions: all.slice(0, -1) });
      await panel.getByRole("button", { name: /^Add Factions, shared with/ }).click();
      await panel.getByRole("option", { name: /The Gulls/ }).click();
      await gone(/^Remove The Gulls from Factions, shared with/);

      // The list of a field that holds one page asks, and another page comes there.
      const ask = async () => {
        await panel.getByRole("button", { name: /^Change Location, shared with/ }).click();
        await panel.getByRole("button", { name: /^None, which empties Location, shared with/ }).click();
        await step.waitFor();
      };
      await ask();
      await onAnotherDevice(page, w, { location: [{ pageId: await made(w.dm, w.id, "place", "The mill") }] });
      await gone(/^Change Location, shared with/);

      // It asks, and the field is emptied there.
      await ask();
      await onAnotherDevice(page, w, { location: null });
      await gone(/^Add Location only you see$/);
    } finally {
      await context.close();
    }
  });
});

describe("a question that another DM's change leaves nothing to ask", () => {
  /** The tab reads again, as when its person comes back to it. */
  const comesBack = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
  const focusOn = (page: Page, button: Locator) => waitFor("the focus on what asked", async () => (await button.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement)) || null);
  /** The campaign with a second DM, who does what the first one's screen has not heard of. */
  const twoDms = async () => {
    const w = await world();
    const ash = await signedUpAccount(server, { email: newAddress("ash"), displayName: "Ash" });
    await addMember(w.id, ash.email, "dm");
    return { ...w, ash };
  };

  test("closes for good in Trash once its page is restored, though it comes back there", async () => {
    const w = await twoDms();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/trash`);
    try {
      const row = page.getByRole("listitem").filter({ hasText: "The drowned bells" });
      const step = page.getByRole("main").getByRole("group");
      await row.getByRole("button", { name: "Delete now", exact: true }).click();
      await step.waitFor();
      const id = (await db.query<{ id: string }>("select id from pages where campaign_id = $1 and title = 'The drowned bells'", [w.id])).rows[0]!.id;
      await api(w.ash, "POST", `${w.id}/pages/${id}/restore`);
      await comesBack(page);
      await row.waitFor({ state: "detached" });
      await api(w.ash, "DELETE", `${w.id}/pages/${id}`);
      await comesBack(page);
      await row.waitFor();
      await draws(page);
      assert.equal(await step.count(), 0, "it asks nothing by itself");
    } finally {
      await context.close();
    }
  });

  test("closes on a member who has the role already, and asks anew, with no press for a moment, about one whose role is another now", async () => {
    const w = await twoDms();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/members`);
    try {
      const list = page.getByRole("region", { name: "Members", exact: true });
      const row = (name: string) => list.getByRole("listitem").filter({ hasText: name });
      const [bree, corin] = [await accountId(w.bree), await accountId(w.corin)];
      const role = (id: string, to: string) => api(w.ash, "POST", `${w.id}/members/${id}/role`, { role: to });
      // The list is read again as the campaign's count of its members changes.
      const joins = async (name: string) => {
        await addMember(w.id, (await signedUpAccount(server, { email: newAddress(name.toLowerCase()), displayName: name })).email, "player");
        await comesBack(page);
        await roleButton(list, name).waitFor();
      };
      await roleButton(list, "Corin").waitFor();
      await pickInRow(list, "Corin", "DM");
      await row("Corin").getByRole("group").waitFor();
      await role(corin, "dm");
      await joins("Dana");
      await row("Corin").getByRole("group").waitFor({ state: "detached" });
      await focusOn(page, roleButton(list, "Corin"));

      await pickInRow(list, "Bree", "Viewer");
      await row("Bree").getByText(/^Make Bree a Viewer\?/).waitFor();
      const change = row("Bree").getByRole("group").getByRole("button", { name: "Change role", exact: true });
      await holdClock(page);
      await pastDoubleTap(page);
      await role(bree, "dm");
      await joins("Eli");
      await row("Bree").getByText(/^Bree stops being a DM at once/).waitFor();
      const sent: string[] = [];
      page.on("request", (request) => void (request.method() === "POST" && sent.push(request.url())));
      await change.click();
      await draws(page);
      assert.deepEqual(sent, [], "the finger was on its way to another question");
      await pastDoubleTap(page);
      await change.click();
      await waitFor("the role sent", () => sent.length === 1 || null);
    } finally {
      await context.close();
    }
  });

  test("closes over a value that another DM wrote anew, which the field then shows", async () => {
    const w = await twoDms();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/pages/${w.person}`);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      const field = panel.getByLabel(/^Status, shared with/);
      const step = panel.getByRole("group", { name: valueWords.removeValueStep });
      await field.selectOption("");
      await step.waitFor();
      await writeValues(w.ash, `${w.id}/pages/${w.person}`, { status: "missing" });
      await comesBack(page);
      await step.waitFor({ state: "detached" });
      assert.equal(await field.inputValue(), "missing");
      assert.deepEqual((await db.query("select value from page_true_values where page_id = $1 and part = 'status'", [w.person])).rows, [{ value: "missing" }]);
      // What this DM writes and then empties is what they were asked about, also where the write lands under the question.
      const hero = await made(w.ash, w.id, "character", "Lio");
      await api(w.ash, "POST", `${w.id}/pages/${hero}/properties`, { trueValues: { class: "Duelist" } });
      await shareItem(w.ash, `${w.id}/pages/${hero}`, await accountId(w.bree), { kind: "field", key: "class" });
      await page.goto(new URL(`/c/${w.id}/pages/${hero}`, page.url()).href);
      await editorReady(page);
      const typed = (await detailsOf(page)).getByLabel(/^Class and level, shared with/);
      await typed.waitFor();
      const write = await holds(page, "POST", /\/properties$/);
      await typed.fill("Smuggler");
      await typed.press("Enter");
      await waitFor("the write out", () => write.held.length === 1 || null);
      await typed.fill("");
      await typed.press("Enter");
      await step.waitFor();
      const stored = page.waitForResponse(/\/properties$/);
      await write.letGo();
      await stored;
      await draws(page);
      assert.equal(await step.count(), 1);
    } finally {
      await context.close();
    }
  });

  test("closes on Sign out once no page is unsaved, and takes no press for a moment after it names others", async () => {
    const w = await world();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}`);
    try {
      await page.waitForFunction(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.epoch") !== null);
      const lands = async (pageId: string) => {
        const key = `hoard.draft.${await accountId(w.dm)}.${pageId}`;
        await page.evaluate((key) => {
          const w = globalThis as unknown as { localStorage: Storage; dispatchEvent(event: unknown): boolean; StorageEvent: new (type: string, init: { key: string; newValue: null }) => unknown };
          w.localStorage.removeItem(key);
          w.dispatchEvent(new w.StorageEvent("storage", { key, newValue: null }));
        }, key);
      };
      await seedCopy(page, w.dm, w.id, w.notes);
      await page.getByRole("button", { name: "Account: Wren" }).click();
      const signOut = page.getByRole("button", { name: "Sign out", exact: true });
      await waitFor("Sign out to ask", async () => (await signOut.getAttribute("aria-expanded")) !== null || null);
      await signOut.click();
      const anyway = page.getByRole("button", { name: "Sign out anyway", exact: true });
      await anyway.waitFor();
      // Its one page is saved by the tab that has it, and nothing is left to lose.
      await lands(w.notes);
      await anyway.waitFor({ state: "detached" });
      await focusOn(page, signOut);
      await seedCopy(page, w.dm, w.id, w.notes);
      await waitFor("Sign out to ask again", async () => (await signOut.getAttribute("aria-expanded")) !== null || null);
      assert.equal(await anyway.count(), 0, "it asks nothing by itself");
      await signOut.click();
      await anyway.waitFor();
      await holdClock(page);
      await pastDoubleTap(page);
      await seedCopy(page, w.dm, w.id, w.plain);
      await page.getByText(/^Changes to 2 pages aren't saved yet\./).waitFor();
      await anyway.click();
      await draws(page);
      assert.equal(await anyway.count(), 1, "the finger was on its way to the one page named before");
      await pastDoubleTap(page);
      await anyway.click();
      await page.waitForURL(/\/signin/);
    } finally {
      await context.close();
    }
  });

  test("takes no press on Change type for a moment after another DM fills a field that goes with it", async () => {
    const w = await twoDms();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/pages/${w.plain}`);
    try {
      await editorReady(page);
      await page.getByRole("button", { name: "Page actions", exact: true }).click();
      const list = page.getByLabel("Change type", { exact: true });
      await list.selectOption("lore");
      const change = page.getByRole("button", { name: "Change type", exact: true });
      await change.waitFor();
      await holdClock(page);
      await pastDoubleTap(page);
      const typeNow = async () => (await db.query<{ type: string }>("select type from pages where id = $1", [w.plain])).rows[0]!.type;
      await api(w.ash, "POST", `${w.id}/pages/${w.plain}/properties`, { trueValues: { location: [{ pageId: await made(w.ash, w.id, "place", "The mill") }] } });
      await comesBack(page);
      await page.getByText(/^Make Odo .*Location/).filter({ visible: true }).waitFor();
      await change.click();
      await draws(page);
      assert.equal(await typeNow(), "person");
      await pastDoubleTap(page);
      await change.click();
      await waitFor("the new type", async () => (await typeNow()) === "lore" || null);
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, LAPTOP]) {
    test(`takes no press for a moment once it comes by itself under a value that more people see by now, at ${size.width} px (D-261225-15)`, async () => {
      const w = await twoDms();
      const { context, page } = await open(size, w.dm, `/c/${w.id}/pages/${w.person}`);
      const stored = async () => (await db.query("select value from page_true_values where page_id = $1 and part = 'status'", [w.person])).rows[0]?.value;
      try {
        await editorReady(page);
        const panel = await detailsOf(page);
        await shareItem(w.ash, `${w.id}/pages/${w.person}`, await accountId(w.corin), { kind: "field", key: "status" });
        await holdClock(page);
        await pastDoubleTap(page);
        await panel.getByLabel(/^Status, /).selectOption("missing");
        const step = panel.getByRole("group", { name: "Corin sees Status now. Your change isn't saved yet.", exact: true });
        await step.waitFor();
        // The finger was on its way to what stood there.
        for (const name of ["Save for Corin too", "Hide it and save", "Discard"]) {
          await tapAt(page, size, await middle(step.getByRole("button", { name, exact: true })));
          await draws(page);
          assert.deepEqual([await step.count(), await stored()], [1, "dead"], name);
        }
        await pastDoubleTap(page);
        await tapAt(page, size, await middle(step.getByRole("button", { name: "Save for Corin too", exact: true })));
        await waitFor("the value stored", async () => (await stored()) === "missing" || null);
        await step.waitFor({ state: "detached" });
      } finally {
        await context.close();
      }
    });
  }
});

describe("what another person's change takes away", () => {
  type Click = { preventDefault(): void; stopImmediatePropagation(): void };
  type Button = El & { addEventListener(type: "click", heard: (e: Click) => void, capture: true): void };
  type Placed = { parentElement: { style: { translate: string } } };
  type Marked = { addEventListener(type: "scroll", heard: (e: Click) => void, capture: true): void; scrollBy(x: number, y: number): void; document: { querySelectorAll(selector: string): Iterable<Button>; elementFromPoint(x: number, y: number): El | null }; innerHeight: number; places: Map<Button, string>; heard: string[] };
  /** Remembers where each control stands that a finger could hit, so one under a menu is new once the menu has gone. */
  const mark = (page: Page) =>
    page.evaluate(() => {
      const w = globalThis as unknown as Marked;
      w.heard = [];
      w.places = new Map(
        [...w.document.querySelectorAll("button, a, select, input")].flatMap((el) => {
          const box = el.getBoundingClientRect();
          return el.contains(w.document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) ? [[el, JSON.stringify(box)] as const] : [];
        }),
      );
    });
  /**
   * The middle of each control in view that stands elsewhere than `mark()`
   * found it, or that no finger could hit then, or with `still` of each
   * that stands where it did. Each notes a press that reaches it, and does
   * nothing by it.
   */
  const controls = (page: Page, still: boolean, among = "button, a, select, input") =>
    page.evaluate(({ still, among }) => {
      const w = globalThis as unknown as Marked;
      return [...w.document.querySelectorAll(among)].flatMap((el) => {
        const box = el.getBoundingClientRect();
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        if ((w.places.get(el) === JSON.stringify(box)) !== still || box.width === 0 || at.y < 0 || at.y > w.innerHeight || !el.contains(w.document.elementFromPoint(at.x, at.y))) return [];
        const name = (el.getAttribute("aria-label") ?? el.textContent ?? el.tagName).slice(0, 40);
        el.addEventListener("click", (e) => {
          w.heard.push(name);
          e.preventDefault();
          e.stopImmediatePropagation();
        }, true);
        return [{ name, at }];
      });
    }, { still, among });
  const heard = (page: Page) => page.evaluate(() => (globalThis as unknown as Marked).heard.splice(0));

  /** What stands over the page's changes, which no list around it guards. */
  const STILL_THERE = "header button, header a, [aria-label='Page actions'], [aria-label^='Who sees this page']";

  type World = Awaited<ReturnType<typeof world>> & { ash: TestAccount };
  const pageOf = (w: World) => `/c/${w.id}/pages/${w.person}`;
  const values = (w: World, trueValues: Record<string, unknown>) => writeValues(w.ash, `${w.id}/pages/${w.person}`, trueValues);
  /** Gives a page a cover, of one color. */
  const coverOn = async (dm: TestAccount, at: string) => {
    const drawn = await sharp({ create: { width: 640, height: 200, channels: 3, background: "#806040" } }).png().toBuffer();
    // The first call of an account reads the session that each write names.
    await api(dm, "GET", at);
    const sent = await fetch(`${server.origin}/api/campaigns/${at}/images`, { method: "POST", headers: { "content-type": "image/png", origin: server.origin, cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: sessions.get(dm.cookie)! }, body: new Uint8Array(drawn) });
    assert.equal(sent.status, 200);
    await api(dm, "POST", `${at}/cover`, { cover: { image: ((await sent.json()) as { image: { id: string } }).image.id, x: 0.5, y: 0.5, description: "" } });
  };
  const step = (page: Page) => page.getByRole("main").getByRole("group").filter({ has: page.getByRole("button", { name: "Cancel", exact: true }) }).last();
  /** With `above`, the same change moves what stands above the step, and the step with it, before the page notes where anything stood. */
  const CASES: { name: string; at(w: World): string; ready: (page: Page) => Promise<unknown>; opens(page: Page): Promise<Locator>; goes(w: World): Promise<unknown>; above?: true }[] = [
    {
      name: "the alias's card",
      at: pageOf,
      ready: editorReady,
      opens: (page) => aliasOf(page),
      goes: async (w) => api(w.ash, "POST", `${w.id}/pages/${w.person}/properties`, asShown((await api<{ page: PageAnswer }>(w.ash, "GET", `${w.id}/pages/${w.person}`)).page, { alias: null })),
    },
    {
      name: "a value's step",
      at: pageOf,
      ready: editorReady,
      async opens(page) {
        await (await detailsOf(page)).getByLabel(/^Status, shared with/).selectOption("");
        return page.getByRole("group", { name: valueWords.removeValueStep });
      },
      goes: (w) => values(w, { status: "missing" }),
    },
    {
      name: "a pages field's step",
      at: pageOf,
      ready: editorReady,
      async opens(page) {
        const panel = await detailsOf(page);
        await panel.getByRole("button", { name: /^Change Location, shared with/ }).click();
        await panel.getByRole("button", { name: /^None, which empties Location, shared with/ }).click();
        return page.getByRole("group", { name: valueWords.removeValueStep });
      },
      goes: (w) => values(w, { location: null }),
    },
    {
      name: "a secret's step",
      at: pageOf,
      ready: editorReady,
      async opens(page) {
        await page.getByRole("button", { name: "Delete secret", exact: true }).click();
        return step(page);
      },
      goes: (w) => api(w.ash, "POST", `${w.id}/pages/${w.person}/body`, { baseRev: 1, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask Odo." }] }] }, newLinks: {} }),
      above: true,
    },
    {
      name: "a trashed page's step",
      at: (w) => `/c/${w.id}/trash`,
      ready: (page) => page.getByRole("button", { name: "Delete now", exact: true }).first().waitFor(),
      async opens(page) {
        await page.getByRole("button", { name: "Delete now", exact: true }).first().click();
        return step(page);
      },
      goes: async (w) => api(w.ash, "POST", `${w.id}/pages/${(await db.query<{ id: string }>("select id from pages where campaign_id = $1 and title = 'The mill'", [w.id])).rows[0]!.id}/restore`),
    },
    {
      name: "the step on a removed member's pages",
      at: (w) => `/c/${w.id}/members`,
      ready: (page) => page.getByRole("button", { name: "Delete now", exact: true }).first().waitFor(),
      async opens(page) {
        await page.getByRole("button", { name: "Delete now", exact: true }).first().click();
        return step(page);
      },
      async goes(w) {
        const { heldSeats } = await api<{ heldSeats: { id: string }[] }>(w.ash, "GET", `${w.id}/members`);
        await api(w.ash, "DELETE", `${w.id}/held-seats/${heldSeats[0]!.id}`);
        await addMember(w.id, (await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" })).email, "player");
      },
    },
    {
      name: "the step of a DM made a Player",
      at: (w) => `/c/${w.id}/settings`,
      ready: (page) => page.getByRole("button", { name: "Archive campaign", exact: true }).waitFor(),
      async opens(page) {
        await page.getByRole("button", { name: "Delete campaign", exact: true }).click();
        return step(page);
      },
      goes: async (w) => api(w.ash, "POST", `${w.id}/members/${await accountId(w.dm)}/role`, { role: "player" }),
      above: true,
    },
    {
      name: "the menu of a page's cover",
      at: (w) => `/c/${w.id}/pages/${w.notes}`,
      ready: editorReady,
      async opens(page) {
        await page.getByRole("button", { name: "Cover", exact: true }).click();
        return page.getByRole("group", { name: "Cover", exact: true });
      },
      goes: (w) => api(w.ash, "POST", `${w.id}/pages/${w.notes}/cover`, { cover: null }),
    },
  ];

  for (const size of [PHONE, LAPTOP])
    for (const it of CASES)
      test(`${it.name} takes with it the press on its way there, at ${size.width} px`, async () => {
        const w = await world();
        const ash = await signedUpAccount(server, { email: newAddress("ash"), displayName: "Ash" });
        await addMember(w.id, ash.email, "dm");
        await api(w.dm, "DELETE", `${w.id}/members/${await accountId(w.corin)}`);
        await made(w.dm, w.id, "lore", "The mill").then((id) => api(w.dm, "DELETE", `${w.id}/pages/${id}`));
        await coverOn(w.dm, `${w.id}/pages/${w.notes}`);
        const { context, page } = await open(size, w.dm, it.at({ ...w, ash }));
        try {
          await it.ready(page);
          const opened = await it.opens(page);
          await opened.waitFor();
          await opened.scrollIntoViewIfNeeded();
          await holdClock(page);
          await pastDoubleTap(page);
          await mark(page);
          await it.goes({ ...w, ash });
          await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
          await opened.waitFor({ state: "detached" });
          await draws(page);
          const under = await controls(page, false);
          assert.ok(under.length > 0, "something came up");
          for (const { at } of under) await tapAt(page, size, at);
          assert.deepEqual(await heard(page), [], "the finger was on its way to what stood there");
          const stood = await controls(page, true, STILL_THERE);
          for (const { at } of stood) await tapAt(page, size, at);
          if (it.above) assert.deepEqual(await heard(page), [], "nobody can tell what moved");
          else {
            assert.ok(stood.length > 0, "something stood still");
            assert.deepEqual(await heard(page), stood.map(({ name }) => name), "it was meant");
          }
          await pastDoubleTap(page);
          for (const { at } of (await controls(page, false)).slice(0, 1)) await tapAt(page, size, at);
          assert.equal((await heard(page)).length, 1, "a moment later a press counts");
        } finally {
          await context.close();
        }
      });

  /** What happens to a step that the page doesn't hear of before the step goes, and whether what stands still then takes a press. */
  const UNHEARD: { name: string; does(step: Placed): void; counts: boolean }[] = [
    { name: "that the page scrolled just before holds back no tap on what stood still", does: () => (globalThis as unknown as Marked).scrollBy(0, 20), counts: true },
    { name: "that was shifted sideways as it went holds back every tap", does: (step) => (step.parentElement.style.translate = "8px"), counts: false },
  ];
  for (const { name, does, counts } of UNHEARD)
    test(`a step ${name}`, async () => {
      const w = await world();
      const ash = await signedUpAccount(server, { email: newAddress("ash"), displayName: "Ash" });
      await addMember(w.id, ash.email, "dm");
      const it = CASES.find(({ name }) => name === "a value's step")!;
      const { context, page } = await open(PHONE, w.dm, it.at({ ...w, ash }));
      try {
        await editorReady(page);
        // Before the step hears of any scroll.
        await page.evaluate(() => (globalThis as unknown as Marked).addEventListener("scroll", (e) => (globalThis as unknown as Marked).heard && e.stopImmediatePropagation(), true));
        const opened = await it.opens(page);
        await opened.waitFor();
        await opened.scrollIntoViewIfNeeded();
        await holdClock(page);
        await pastDoubleTap(page);
        await mark(page);
        const was = await middle(opened);
        await opened.evaluate(does as unknown as (step: unknown) => void);
        const now = await middle(opened);
        assert.deepEqual([was.x - now.x, was.y - now.y].map(Math.round), counts ? [0, 20] : [-8, 0]);
        await mark(page);
        await it.goes({ ...w, ash });
        await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
        await opened.waitFor({ state: "detached" });
        await draws(page);
        const stood = await controls(page, true, STILL_THERE);
        assert.ok(stood.length > 0, "something stood still");
        for (const { at } of stood) await tapAt(page, PHONE, at);
        assert.deepEqual(await heard(page), counts ? stood.map(({ name }) => name) : []);
      } finally {
        await context.close();
      }
    });

  test("a step that goes behind a sheet holds back no tap on the sheet", async () => {
    const w = await world();
    const ash = await signedUpAccount(server, { email: newAddress("ash"), displayName: "Ash" });
    await addMember(w.id, ash.email, "dm");
    const it = CASES.find(({ name }) => name === "a value's step")!;
    const { context, page } = await open(PHONE, w.dm, it.at({ ...w, ash }));
    try {
      await editorReady(page);
      const opened = await it.opens(page);
      await opened.waitFor();
      const at = await middle(opened);
      await holdClock(page);
      await page.getByRole("button", { name: "Menu", exact: true }).tap();
      const sheet = page.getByRole("dialog");
      await sheet.waitFor();
      await pastDoubleTap(page);
      await sheet.evaluate((el) => {
        const w = globalThis as unknown as Marked;
        w.heard = [];
        (el as unknown as Button).addEventListener("click", (e) => {
          w.heard.push("the sheet");
          e.preventDefault();
          e.stopImmediatePropagation();
        }, true);
      });
      await it.goes({ ...w, ash });
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await opened.waitFor({ state: "detached" });
      await draws(page);
      await tapAt(page, PHONE, at);
      assert.deepEqual(await heard(page), ["the sheet"]);
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, LAPTOP])
    test(`the card that the person's own press took away holds back no tap elsewhere, at ${size.width} px`, async () => {
      const w = await world();
      const { context, page } = await open(size, w.dm, pageOf({ ...w, ash: w.dm }));
      try {
        await editorReady(page);
        const card = await aliasOf(page);
        await card.getByRole("button", { name: valueWords.removeAlias, exact: true }).click();
        const actions = page.getByRole("button", { name: "Page actions", exact: true });
        const removed = await holds(page, "POST", /\/pages\/[^/]+\/properties$/);
        await holdClock(page);
        await pastDoubleTap(page);
        await step(page).getByRole("button", { name: valueWords.removeAlias, exact: true }).click();
        await waitFor("the removal on its way", async () => removed.held.length > 0 || null);
        // The answer comes later than the press, whose own moment the page counts by a timer.
        await pastDoubleTap(page);
        await removed.letGo();
        await card.waitFor({ state: "detached" });
        await draws(page);
        await tapAt(page, size, await middle(actions));
        await page.getByRole("group", { name: "Page actions" }).waitFor();
      } finally {
        await context.close();
      }
    });
});

describe("a question that opens under a field", () => {
  test("fills each line of a narrow phone with a step where they don't fit one", async () => {
    const w = await world();
    const ash = await signedUpAccount(server, { email: newAddress("ash"), displayName: "Ash" });
    await addMember(w.id, ash.email, "dm");
    const { context, page } = await open(NARROW, w.dm, `/c/${w.id}/pages/${w.person}`);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      const at = `${w.id}/pages/${w.person}`;
      await api(ash, "POST", `${at}/audience`, asShown((await api<{ page: PageAnswer }>(ash, "GET", at)).page, { audience: "party", item: { kind: "field", key: "status" } }));
      await panel.getByLabel(/^Status, /).selectOption("missing");
      const step = panel.getByRole("group", { name: "The party sees Status now. Your change isn't saved yet.", exact: true });
      const boxOf = async (part: Locator) => (await part.boundingBox())!;
      const words = await boxOf(step.locator("p").first());
      const [save, hide] = await Promise.all(["Save for the party too", "Hide it and save"].map((name) => boxOf(step.getByRole("button", { name, exact: true }))));
      assert.ok(hide!.y >= save!.y + save!.height, "each on a line of its own");
      for (const [name, box] of [["save", save!], ["hide", hide!]] as const) assert.deepEqual([Math.round(box.x), Math.round(box.width)], [Math.round(words.x), Math.round(words.width)], name);
    } finally {
      await context.close();
    }
  });

  test("keeps the focus that Enter in the emptied field gave it, and goes once the field holds something else", async () => {
    const w = await world();
    const hero = await made(w.dm, w.id, "character", "Kestrel");
    await api(w.dm, "POST", `${w.id}/pages/${hero}/properties`, { trueValues: { class: "Rogue 5" } });
    await api(w.dm, "POST", `${w.id}/pages/${hero}/audience`, { audience: "party" });
    await shareItem(w.dm, `${w.id}/pages/${hero}`, await accountId(w.bree), { kind: "field", key: "class" });
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/pages/${hero}`);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      const field = panel.getByRole("textbox", { name: /^Class and level, shared with/ });
      const step = panel.getByRole("group", { name: valueWords.removeValueStep });
      const question = step.getByText(valueWords.removeValueStep, { exact: true });
      const focused = () => question.evaluate((el) => (el as unknown as { ownerDocument: { activeElement: unknown } }).ownerDocument.activeElement === el);

      // Left empty, it asks and leaves the focus where the person went.
      await field.fill("");
      await page.keyboard.press("Tab");
      await step.waitFor();
      assert.equal(await focused(), false);
      await field.focus();
      await page.keyboard.press("Enter");
      await waitFor("the question has the focus", async () => (await focused()) || null);
      await page.waitForTimeout(300);
      assert.equal(await focused(), true, "and keeps it past the field's own blur");

      await field.fill("Rogue 6");
      await page.keyboard.press("Enter");
      await step.waitFor({ state: "detached" });
      await waitFor("the new value stored", async () => (await db.query("select 1 from page_true_values where page_id = $1 and value #>> '{}' = 'Rogue 6'", [hero])).rowCount || null);
    } finally {
      await context.close();
    }
  });
});

/** The edge and the ground a button is drawn with, which only a step that acts has in red. */
const redOf = (button: Locator) =>
  button.evaluate((el) => {
    const { borderTopColor, backgroundColor } = (globalThis as unknown as { getComputedStyle(el: unknown): { borderTopColor: string; backgroundColor: string } }).getComputedStyle(el);
    return [borderTopColor, backgroundColor];
  });

describe("an answer given while another is on its way", () => {
  test("is sent as well, for a second invite and a second device, and each row shows its own wait", async () => {
    await clearLoopbackLimits();
    const dm = await signedUpAccount(server, { displayName: "Wren" });
    const { id } = await newCampaign(server, dm, "Lanterns of Vel");
    for (let i = 0; i < 3; i++) await newInvite(server, dm, id);
    for (let i = 0; i < 3; i++) await signInCookie(server, dm);
    const { context, page } = await open(LAPTOP, dm, `/c/${id}/members`);
    try {
      const invites = page.getByRole("region", { name: "Invites that still work" });
      // One whose answer is out keeps its question, "Revoke?".
      const revokes = invites.getByRole("button", { name: /^Revoke/ });
      await revokes.nth(2).waitFor();
      const revoked = await holds(page, "DELETE", /\/invites\/[^/]+$/);
      for (const n of [1, 2]) {
        const question = revokes.nth(n - 1);
        await question.click();
        await page.waitForTimeout(600);
        assert.equal(await question.innerText(), "Revoke?");
        const armed = await redOf(question);
        await question.click();
        await waitFor(`${n} sent`, () => revoked.held.length === n || null);
        await page.mouse.move(0, 0);
        assert.deepEqual(await redOf(revokes.nth(n - 1)), armed, "it keeps the red of the question while its answer is out");
        assert.notDeepEqual(await redOf(revokes.nth(2)), armed);
        assert.deepEqual(await revokes.evaluateAll((all) => all.map((el) => (el as unknown as El).getAttribute("aria-busy"))), n === 1 ? ["true", null, null] : ["true", "true", null]);
      }
      await revoked.letGo();
      await waitFor("one invite left", async () => (await revokes.count()) === 1 || null);

      const account = await goTo(context, "/account");
      await openLine(account.getByRole("region", { name: "Signed-in devices" }));
      const outs = account.getByRole("region", { name: "Signed-in devices" }).getByRole("button", { name: /^Sign out .+, last used / });
      await outs.nth(2).waitFor();
      const ended = await holds(account, "DELETE", /\/sessions\/[^/]+$/);
      for (const n of [1, 2]) {
        await outs.nth(n - 1).click();
        await waitFor(`${n} sent`, () => ended.held.length === n || null);
      }
      assert.deepEqual(await outs.evaluateAll((all) => all.map((el) => (el as unknown as El).getAttribute("aria-busy"))), ["true", "true", null]);
      await ended.letGo();
      await waitFor("one other device left", async () => (await outs.count()) === 1 || null);
    } finally {
      await context.close();
    }
  });

  test("is sent as well for a second member, whose question and focus the first one's answer leaves alone", async () => {
    const w = await world();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/members`);
    try {
      const list = page.getByRole("region", { name: "Members", exact: true });
      // Not the seat held for a member once they are removed.
      const row = (name: string) => list.getByRole("listitem").filter({ hasText: name }).filter({ hasNotText: /·\suntil / });
      const step = (name: string) => row(name).getByRole("group");
      await roleButton(list, "Corin").waitFor();
      const removed = await holds(page, "DELETE", /\/members\/[^/]+$/);
      await pickInRow(list, "Bree", "Remove from campaign");
      await step("Bree").getByRole("button", { name: "Remove", exact: true }).click();
      await waitFor("the first sent", () => removed.held.length === 1 || null);
      await pickInRow(list, "Corin", "Remove from campaign");
      const second = step("Corin").getByRole("button", { name: "Remove", exact: true });
      await second.waitFor();
      assert.equal(await second.getAttribute("aria-busy"), null, "nothing of its own is out");
      await removed.held[0]!.continue();
      await row("Bree").getByText("Removed", { exact: true }).waitFor();
      assert.equal(await step("Corin").count(), 1, "its question still stands");
      assert.equal(await step("Corin").locator(":focus").count(), 1, "and keeps the focus");
      await page.waitForTimeout(600);
      await second.click();
      await waitFor("the second sent", () => removed.held.length === 2 || null);
      await removed.held[1]!.continue();
      await row("Corin").getByText("Removed", { exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("never goes out under the account that signed in while it waited", async () => {
    await clearLoopbackLimits();
    const [dm, other] = [await signedUpAccount(server, { displayName: "Wren" }), await signedUpAccount(server, { email: newAddress("odo"), displayName: "Odo" })];
    const { id } = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(id, other.email, "dm");
    await newInvite(server, dm, id);
    const { context, page } = await open(LAPTOP, dm, `/c/${id}/members`);
    try {
      const invites = page.getByRole("region", { name: "Invites that still work" });
      const revoke = invites.getByRole("button", { name: /^Revoke/ });
      await revoke.waitFor();
      const codes = await holds(page, "POST", /\/invites\/[^/]+\/code$/);
      const revokes: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "DELETE" && req.url().includes("/invites/")) revokes.push(new URL(req.url()).pathname);
      });
      await invites.getByRole("button", { name: "New code", exact: true }).click();
      await waitFor("the new code asked for", () => codes.held.length === 1 || null);
      await revoke.click();
      await page.waitForTimeout(600);
      await askedOf(invites).click();
      await waitFor("its wait", async () => (await revoke.getAttribute("aria-busy")) === "true" || null);

      await page.getByRole("button", { name: "Account: Wren", exact: true }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByLabel("Email", { exact: true }).fill(other.email);
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("button", { name: "Account: Odo", exact: true }).waitFor();
      const answered = page.waitForResponse((res) => /\/invites\/[^/]+\/code$/.test(res.url()));
      await codes.letGo();
      await answered;
      await page.waitForTimeout(300);
      assert.deepEqual(revokes, []);
    } finally {
      await context.close();
    }
  });

  test("takes an only-you value away once the write before it is done, and the page says Saving until then (SAY-OPUS-6)", async () => {
    const w = await world();
    const { context, page } = await open(LAPTOP, w.dm, `/c/${w.id}/pages/${w.plain}`);
    try {
      await editorReady(page);
      const panel = await detailsOf(page);
      const hidden = panel.getByLabel("Status, only you", { exact: true });
      await hidden.waitFor();
      const writes = await holds(page, "POST", /\/properties$/);
      await panel.getByRole("button", { name: "Add Status", exact: true }).click();
      await panel.getByLabel("Status", { exact: true }).selectOption("alive");
      await waitFor("the first write sent", () => writes.held.length === 1 || null);
      assert.equal(await hidden.isDisabled(), false, "another field's write is no wait of its own");
      await hidden.selectOption("");
      // The list can still be changed back while its removal waits, so the wait shows in the page's status.
      const saves = page.getByRole("status", { name: "Autosave" });
      await waitFor("its wait", async () => ((await hidden.inputValue()) === "" && (await saves.textContent()) === "Saving…") || null);
      assert.equal(writes.held.length, 1, "it waits for the first");
      await writes.letGo();
      await hidden.waitFor({ state: "detached" });
      await saves.getByText("Saved", { exact: true }).waitFor();
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from page_true_values where page_id = $1", [w.plain]);
      assert.equal(rows[0]!.n, 0);
    } finally {
      await context.close();
    }
  });
});
