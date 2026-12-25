import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page, Route } from "playwright-core";
import { sha256 } from "#core/server/tokens.ts";
import { clearLoopbackLimits, newAddress, PASSWORD, signedUpAccount, signInCookie, stillSignedIn, useSession, type TestAccount } from "./accounts.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, openLine, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * The Account page in the browser (docs/design/m1-accounts.md, sections 7
 * and 11, Flows end to end and Narrow screens): two devices and signing one
 * out from **Signed-in devices**, a password change ending the other,
 * **Sign out all other devices**, and **Delete account**, the card's lines
 * with the browser's Back and the page's own, then every state
 * of the page at 320, 360, 390 and 768 px with nothing overflowing
 * sideways and 44 px targets on phones, a long device label and the
 * longest local part an address may have among them. This server has no
 * email, so **Change email** moves the account at once.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";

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

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

// The file signs up about as many accounts as one address may in an hour.
beforeEach(clearLoopbackLimits);

async function open(size: Size, path: string, cookie: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, { cookie });
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await page.goto(server.origin + path);
  await page.locator("section, header").first().waitFor();
  return { context, page };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  if (size.width === 320 || size.width === 390) await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

async function focusedRole(page: Page): Promise<string | null> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("role") ?? null);
}

/** The devices still signed in. One signed out keeps its row until the page is opened again. */
function devicesIn(page: Page) {
  return area(page, "Signed-in devices").getByRole("listitem").filter({ hasNotText: "Signed out" });
}

async function waitForDevices(page: Page, n: number): Promise<void> {
  await openLine(area(page, "Signed-in devices"));
  const list = devicesIn(page);
  for (let i = 0; i < 100 && (await list.count()) !== n; i++) await page.waitForTimeout(50);
  assert.equal(await list.count(), n);
}

/** One area of the page, by its heading: a line of the card, or Delete account's own card. */
function area(page: Page, title: string) {
  return page.getByRole("region", { name: title, exact: true });
}

/** One line of the card, opened. */
async function opened(page: Page, title: string): Promise<Locator> {
  const part = area(page, title);
  await openLine(part);
  return part;
}

async function focusedId(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id);
}

/** What has focus, as a screen reader would name it: its label, or its text. */
async function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = (globalThis as unknown as { document: { activeElement: { tagName: string; id: string; getAttribute(n: string): string | null; textContent: string | null; labels?: { textContent: string | null }[] } | null } }).document.activeElement;
    if (!el || el.tagName === "BODY") return "(the page)";
    const label = el.getAttribute("aria-label") ?? el.labels?.[0]?.textContent ?? el.textContent ?? "";
    return `${el.tagName.toLowerCase()}: ${label.trim()}`;
  });
}

/** Presses Tab until `want` has focus, at most `limit` times, and returns every stop on the way. */
async function tabTo(page: Page, want: RegExp, limit = 60): Promise<string[]> {
  const stops: string[] = [];
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press("Tab");
    const now = await focused(page);
    stops.push(now);
    if (want.test(now)) return stops;
  }
  throw new Error(`Tab never reached ${want}: ${stops.join(" | ")}`);
}

/**
 * Holds the answers to one route: each request reaches the server at once,
 * and its answer reaches the page only when released, so a test can act
 * while an answer is late.
 */
function holdAnswers(page: Page, url: string) {
  const held: Array<() => Promise<void>> = [];
  let arrived = () => {};
  const handler = async (route: Route) => {
    // Sent from here, not with route.fetch(), which stores the answer's
    // cookies in the browser at once, so a held answer that sets one would
    // not be late at all.
    const request = route.request();
    const headers = Object.fromEntries(Object.entries(await request.allHeaders()).filter(([name]) => !name.startsWith(":") && name !== "host" && name !== "content-length"));
    const res = await fetch(request.url(), { method: request.method(), headers, body: request.postDataBuffer() ?? undefined });
    const body = Buffer.from(await res.arrayBuffer());
    const answer: Record<string, string> = {};
    // fetch() has already undone any compression, so the body goes as it is.
    res.headers.forEach((value, name) => {
      if (name !== "content-encoding" && name !== "content-length" && name !== "transfer-encoding") answer[name] = value;
    });
    held.push(() => route.fulfill({ status: res.status, headers: answer, body }));
    arrived();
  };
  return {
    async start(): Promise<void> {
      await page.route(url, handler);
    },
    /** Resolves once a request has reached the server and its answer is held. */
    next(): Promise<void> {
      return held.length > 0 ? Promise.resolve() : new Promise((resolve) => (arrived = resolve));
    },
    async release(): Promise<void> {
      for (const fulfill of held.splice(0)) await fulfill();
      await page.unroute(url, handler);
    },
  };
}

/** The account's sessions that have not expired. */
async function liveSessions(email: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("select count(*)::int as n from auth_sessions s join users u on u.id = s.user_id where u.email = $1 and s.expires_at > now()", [email]);
  return rows[0]?.n ?? 0;
}

async function devicesListed(page: Page): Promise<number> {
  await openLine(area(page, "Signed-in devices"));
  const list = devicesIn(page);
  await list.first().waitFor();
  return list.count();
}

/** A session row as another device of the account would leave it, with a label longer than any browser's. */
async function longLabelDevice(account: TestAccount): Promise<void> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
  await db.query("insert into auth_sessions (id, user_id, token_hash, device_label, last_seen_at, expires_at) values ($1, $2, $3, $4, now() - interval '3 hours', now() + interval '180 days')", [
    randomUUID(),
    rows[0]!.id,
    sha256(randomUUID()),
    "Firefox Developer Edition on a Framework Laptop Running Linux",
  ]);
}

describe("two devices and the account's changes", () => {
  test("sign out one device, change the password, sign out the rest, then delete the account", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const other = await signInCookie(server, account);
    const { context, page } = await open(PHONE, "/account", account.cookie);
    try {
      await page.getByRole("heading", { level: 1, name: "Account" }).waitFor();
      await area(page, "Email").getByText(account.email, { exact: true }).waitFor();
      await (await opened(page, "Email")).getByText("Only you and the person who runs this server see this").waitFor();
      assert.equal(await devicesListed(page), 2);
      await area(page, "Signed-in devices").getByText("This device").waitFor();
      await layoutOk(page, PHONE, "flow-account");

      const devices = area(page, "Signed-in devices");
      const rows = async () => Promise.all((await devices.getByRole("listitem").all()).map((row) => row.boundingBox()));
      const before = await rows();
      await devices.getByRole("button", { name: /^Sign out Safari on Mac/ }).tap();
      await devices.getByRole("button", { name: /^Sign out Safari on Mac/ }).waitFor({ state: "detached" });
      await devices.getByText("Signed out", { exact: true }).waitFor();
      assert.equal(await devicesListed(page), 1);
      assert.deepEqual(await rows(), before, "its row keeps its place, so a second quick tap meets nothing else");
      await devices.getByRole("heading").getByText("1", { exact: true }).waitFor();
      assert.equal(await stillSignedIn(server, other), false, "the other device is signed out");

      const again = await signInCookie(server, account);
      await page.reload();
      assert.equal(await devicesListed(page), 2);
      const passwordArea = await opened(page, "Password");
      await passwordArea.getByLabel("Current password").fill("not-the-password-at-all");
      await passwordArea.getByRole("button", { name: "Use a suggested password" }).tap();
      await passwordArea.getByRole("button", { name: "Change password" }).tap();
      await passwordArea.getByText("That isn't your current password.").first().waitFor();
      await passwordArea.getByLabel("Current password").fill(PASSWORD);
      await passwordArea.getByLabel("New password").fill(NEW_PASSWORD);
      await passwordArea.getByRole("button", { name: "Change password" }).tap();
      await passwordArea.getByText("Password changed. Every other device is signed out.").waitFor();
      await layoutOk(page, PHONE, "flow-password-changed");
      assert.equal(await stillSignedIn(server, again), false, "a password change signs the other device out");
      assert.equal(await stillSignedIn(server, account.cookie), false, "and gives this one a new token");
      await page.reload();
      await page.getByRole("heading", { level: 1, name: "Account" }).waitFor();
      assert.equal(await devicesListed(page), 1, "this device stays signed in, with its new cookie");

      const changed = { ...account, password: NEW_PASSWORD };
      const third = await signInCookie(server, changed);
      const fourth = await signInCookie(server, changed);
      await page.reload();
      assert.equal(await devicesListed(page), 3);
      await area(page, "Signed-in devices").getByRole("button", { name: "Sign out all other devices" }).tap();
      await area(page, "Signed-in devices").getByText("Every other device is signed out.").waitFor();
      assert.equal(await devicesListed(page), 1);
      assert.equal(await stillSignedIn(server, third), false);
      assert.equal(await stillSignedIn(server, fourth), false);

      const deleteArea = area(page, "Delete account");
      await deleteArea.getByText("This deletes your account and signs out every device. This can't be undone.").waitFor();
      await deleteArea.getByRole("button", { name: "Delete account" }).tap();
      await deleteArea.getByLabel("Current password").fill(PASSWORD);
      await deleteArea.getByRole("button", { name: "Delete my account" }).tap();
      await deleteArea.getByText("That isn't your current password.").first().waitFor();
      await layoutOk(page, PHONE, "flow-delete-wrong");
      await deleteArea.getByLabel("Current password").fill(NEW_PASSWORD);
      await deleteArea.getByRole("button", { name: "Delete my account" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByLabel("Email", { exact: true }).fill(account.email);
      await page.getByLabel("Password", { exact: true }).fill(NEW_PASSWORD);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.getByText("That email and password don't match. Check both and try again.").first().waitFor();
    } finally {
      await context.close();
    }
  });

  test("the header's menu opens the Account page, and its name follows a change at once", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(PHONE, "/", account.cookie);
    try {
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("link", { name: "Account" }).tap();
      await page.waitForURL(`${server.origin}/account`);
      const nameArea = await opened(page, "Display name");
      await nameArea.getByLabel("New name").fill("Bree of the Vale");
      const save = nameArea.getByRole("button", { name: "Save" });
      const before = await save.boundingBox();
      await save.tap();
      await nameArea.getByText("Name saved.").waitFor();
      await nameArea.getByText("Saved", { exact: true }).waitFor();
      assert.deepEqual(await save.boundingBox(), before, "the words that say it worked move nothing");
      await nameArea.getByRole("heading").getByText("Bree of the Vale", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Account: Bree of the Vale" }).waitFor();
    } finally {
      await context.close();
    }
  });

  for (const size of [PHONE, WIDTHS[3]]) {
    test(`each line says what it holds and opens its own form, the browser's Back shuts the last one, and Back at the top leaves, at ${size.width} px`, async () => {
      const account = await signedUpAccount(server, { displayName: "Bree" });
      const { context, page } = await open(size, "/campaigns", account.cookie);
      const press = (target: Locator) => (size.phone ? target.tap() : target.click());
      const line = (title: string) => area(page, title).getByRole("heading").getByRole("button");
      const isOpen = async () => {
        const open: string[] = [];
        for (const title of ["Email", "Display name", "Password", "Signed-in devices"]) if ((await line(title).getAttribute("aria-expanded")) === "true") open.push(title);
        return open;
      };
      const visit = async () => {
        await press(page.getByRole("button", { name: "Account: Bree" }));
        await press(page.getByRole("link", { name: "Account", exact: true }));
        await page.getByRole("heading", { level: 1, name: "Account" }).waitFor();
      };
      const back = page.getByRole("button", { name: "Back", exact: true });
      const atCampaigns = () => page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      try {
        await atCampaigns();
        await visit();
        assert.deepEqual(await isOpen(), []);
        await line("Email").getByText(account.email, { exact: true }).waitFor();
        await line("Display name").getByText("Bree", { exact: true }).waitFor();
        await line("Signed-in devices").getByText("1", { exact: true }).waitFor();
        assert.equal(await page.locator('main [data-kind="main"]').count(), 0, "no form shows until it is asked for");
        await layoutOk(page, size, "account-lines");

        await press(line("Email"));
        assert.equal(await focusedId(page), "newEmail", "the cursor is in the first field");
        await press(line("Password"));
        assert.equal(await focusedId(page), "currentPassword");
        assert.deepEqual(await isOpen(), ["Email", "Password"]);
        await page.goBack();
        await waitFor("Password shut", async () => (await isOpen()).length === 1 || null);
        assert.deepEqual(await isOpen(), ["Email"]);
        assert.equal(new URL(page.url()).pathname, "/account");
        assert.match(await focused(page), /^button: Password/, "the focus waits on the line that shut");

        // A line shut by hand keeps what was typed, and takes its step of the browser's history with it.
        await area(page, "Email").getByLabel("New email").fill("bree@example.com");
        await press(line("Email"));
        assert.deepEqual(await isOpen(), []);
        await press(line("Email"));
        assert.equal(await area(page, "Email").getByLabel("New email").inputValue(), "bree@example.com");
        // Cancel drops it.
        await press(area(page, "Email").getByRole("button", { name: "Cancel" }));
        assert.match(await focused(page), /^button: Email/);
        await press(line("Email"));
        assert.equal(await area(page, "Email").getByLabel("New email").inputValue(), "");
        await press(line("Email"));
        await sleep(200);
        await page.goBack();
        await atCampaigns();

        // The first line opened can be shut first, and the other one stays.
        await visit();
        await press(line("Email"));
        await press(line("Password"));
        await press(line("Email"));
        await sleep(200);
        assert.deepEqual(await isOpen(), ["Password"]);
        await press(back);
        await atCampaigns();

        // Forward from there opens the line that was shut, and Back shuts it, so each step shows something else.
        await visit();
        await press(line("Email"));
        await press(line("Password"));
        await press(line("Email"));
        await sleep(200);
        for (const [go, open] of [["goForward", ["Email", "Password"]], ["goBack", ["Password"]], ["goBack", []]] as const) {
          await page[go]();
          await waitFor(`${go} to ${open.join(" and ") || "no line"}`, async () => (await isOpen()).join() === open.join() || null);
        }
        await page.goBack();
        await atCampaigns();

        // Opened by its address, the page has none before it.
        const fresh = await context.newPage();
        await fresh.goto(`${server.origin}/account`);
        await press(fresh.getByRole("button", { name: "Back", exact: true }));
        await fresh.waitForURL(`${server.origin}/campaigns`);
      } finally {
        await context.close();
      }
    });
  }

  test("a device signed out elsewhere goes to Sign in on its next change", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(PHONE, "/account", account.cookie);
    try {
      await page.getByRole("heading", { level: 1, name: "Account" }).waitFor();
      await db.query("delete from auth_sessions where token_hash = $1", [sha256(account.cookie)]);
      await (await opened(page, "Display name")).getByRole("button", { name: "Save" }).tap();
      await page.waitForURL(`${server.origin}/signin?next=%2Faccount`);
    } finally {
      await context.close();
    }
  });
});

describe("the keyboard alone", () => {
  test("the header's menu: Enter on its button, Tab to Your campaigns, Account then Sign out, Escape back, and Tab out of either end", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(WIDTHS[3], "/", account.cookie);
    try {
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      await tabTo(page, /^button: Account: Bree$/);
      const menu = page.getByRole("link", { name: "Account", exact: true });

      await page.keyboard.press("Enter");
      await menu.waitFor();
      assert.equal(await focused(page), "a: Your campaigns", "opening moves focus to the first item");
      await page.keyboard.press("Tab");
      assert.equal(await focused(page), "a: Account");
      await page.keyboard.press("Tab");
      assert.equal(await focused(page), "button: Sign out");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      assert.equal(await focused(page), "button: Account: Bree", "Escape returns focus to the button");

      // Shift+Tab from the first item goes back to the button and closes the menu.
      await page.keyboard.press("Enter");
      await menu.waitFor();
      await page.keyboard.press("Shift+Tab");
      await menu.waitFor({ state: "detached" });
      assert.equal(await focused(page), "button: Account: Bree");

      // Tab from the last item goes on to what follows the button in the page, and closes the menu.
      const marked = await page.evaluate(() => {
        type El = { getAttribute(n: string): string | null; setAttribute(n: string, v: string): void; tabIndex: number };
        const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<El> } }).document;
        const all = Array.from(doc.querySelectorAll('a[href], button, input, [tabindex]')).filter((el) => el.tabIndex >= 0);
        const next = all[all.findIndex((el) => el.getAttribute("aria-label") === "Account: Bree") + 1];
        next?.setAttribute("data-after-menu", "");
        return next !== undefined;
      });
      assert.ok(marked, "something follows the button");
      await page.keyboard.press("Enter");
      await menu.waitFor();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await menu.waitFor({ state: "detached" });
      const onNext = await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { hasAttribute(n: string): boolean } | null } }).document.activeElement?.hasAttribute("data-after-menu") ?? false);
      assert.equal(onNext, true, `focus went on to what follows the button, not ${await focused(page)}`);

      // Focus that moves anywhere else, such as a screen reader's jump to a heading or a field, closes the menu where it went.
      await tabTo(page, /^button: Account: Bree$/);
      await page.keyboard.press("Enter");
      await menu.waitFor();
      await page.locator("[data-after-menu]").focus();
      await menu.waitFor({ state: "detached" });

      // Account by the keyboard: the page changes and focus waits on the button.
      await tabTo(page, /^button: Account: Bree$/);
      await page.keyboard.press("Enter");
      await menu.waitFor();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await page.waitForURL(`${server.origin}/account`);
      assert.equal(await focused(page), "button: Account: Bree");
      await menu.waitFor({ state: "detached" });

      // Sign out by the keyboard.
      await page.keyboard.press("Enter");
      await menu.waitFor();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await page.waitForURL(`${server.origin}/signin`);
    } finally {
      await context.close();
    }
  });

  test("the Account page in tab order, Cancel back to Delete account, and focus on the words after a device action", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    await signInCookie(server, account);
    await signInCookie(server, account);
    const { context, page } = await open(WIDTHS[3], "/account", account.cookie);
    try {
      assert.equal(await devicesListed(page), 3);
      await opened(page, "Email");
      await opened(page, "Display name");
      await opened(page, "Password");
      await page.getByRole("button", { name: "Back", exact: true }).focus();
      const stops = await tabTo(page, /^button: Delete account$/);
      const wanted = [/^button: Account: Bree$/, /^button: Email/, /^input: New email$/, /^input: Current password$/, /^button: Change email$/, /^button: Cancel$/, /^button: Display name/, /^input: New name$/, /^button: Save$/, /^input: Current password$/, /^input: New password$/, /^button: Use a suggested password$/, /^button: Change password$/, /^button: Cancel$/, /^button: Signed-in devices/, /^button: Sign out Safari on Mac/, /^button: Sign out Safari on Mac/, /^button: Sign out all other devices$/, /^button: Delete account$/];
      let at = 0;
      for (const stop of stops) if (at < wanted.length && wanted[at]!.test(stop)) at++;
      assert.equal(at, wanted.length, `every control in order: ${stops.join(" | ")}`);

      await page.keyboard.press("Enter");
      assert.equal(await focused(page), "p: Delete your account? Your password confirms it.", "the step opens on its question");
      await tabTo(page, /^button: Cancel$/, 3);
      await page.keyboard.press("Enter");
      await area(page, "Delete account").getByRole("button", { name: "Delete my account" }).waitFor({ state: "detached" });
      assert.equal(await focused(page), "button: Delete account", "Cancel returns focus to Delete account");

      const devices = area(page, "Signed-in devices");
      await devices.getByRole("button", { name: /^Sign out Safari on Mac/ }).first().focus();
      await page.keyboard.press("Enter");
      await waitForDevices(page, 2);
      assert.equal(await focusedRole(page), "status", "focus waits on the words in the button's place, not the page");
      assert.equal(await focused(page), "p: Signed out");

      await devices.getByRole("button", { name: "Sign out all other devices" }).focus();
      await page.keyboard.press("Enter");
      await devices.getByText("Every other device is signed out.").waitFor();
      await devices.getByRole("button", { name: "Sign out all other devices" }).waitFor({ state: "detached" });
      assert.equal(await focusedRole(page), "status");
      assert.equal(await focused(page), "p: Every other device is signed out.");
    } finally {
      await context.close();
    }
  });
});

describe("answers that arrive late", () => {
  test("a name change's late answer keeps the address the account moved to since, and a move's late answer keeps the newer name", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(PHONE, "/account", account.cookie);
    const ask = async (to: string) => {
      await (await opened(page, "Email")).getByLabel("New email").fill(to);
      await area(page, "Email").getByLabel("Current password").fill(PASSWORD);
      await area(page, "Email").getByRole("button", { name: "Change email" }).click();
    };
    const rename = async (name: string) => {
      await (await opened(page, "Display name")).getByLabel("New name").fill(name);
      await area(page, "Display name").getByRole("button", { name: "Save" }).tap();
    };
    try {
      const lateName = holdAnswers(page, "**/api/account/name");
      await lateName.start();
      await rename("Bree of the Vale");
      await lateName.next();
      const to = newAddress("moved-late");
      await ask(to);
      await area(page, "Email").getByText("Email changed. Every other device is signed out.").waitFor();
      await lateName.release();
      await area(page, "Display name").getByText("Name saved.").waitFor();
      await page.waitForTimeout(500);
      await area(page, "Email").getByText(to, { exact: true }).waitFor();
      assert.equal(await area(page, "Email").getByText(account.email, { exact: true }).count(), 0, "the address from before the move stays off the screen");
      await page.getByRole("button", { name: "Account: Bree of the Vale" }).waitFor();

      const lateMove = holdAnswers(page, "**/api/account/email");
      await lateMove.start();
      const again = newAddress("moved-again");
      await ask(again);
      await lateMove.next();
      await rename("Bree Ashgrove");
      await page.getByRole("button", { name: "Account: Bree Ashgrove" }).waitFor();
      await lateMove.release();
      await area(page, "Email").getByText("Email changed. Every other device is signed out.").waitFor();
      await page.waitForTimeout(500);
      await page.getByRole("button", { name: "Account: Bree Ashgrove" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Account: Bree of the Vale" }).count(), 0, "the name from before the rename stays off the screen");
      await area(page, "Email").getByText(again, { exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a button that waits for its answer keeps its size, its color and the focus, and shows a spinner", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(PHONE, "/account", account.cookie);
    try {
      const save = area(page, "Display name").getByRole("button", { name: "Save", exact: true });
      const look = () => save.evaluate((el) => ((r, s) => [r.width, r.height, r.x, s.backgroundColor, s.color])(el.getBoundingClientRect(), (globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string; color: string } }).getComputedStyle(el)));
      const late = holdAnswers(page, "**/api/account/name");
      await late.start();
      await (await opened(page, "Display name")).getByLabel("New name").fill("Bree of the Vale");
      const rest = await look();
      await save.focus();
      await page.keyboard.press("Enter");
      await late.next();
      const spinner = save.locator("[data-hoard-spinner]");
      await spinner.waitFor();
      assert.equal(await save.getAttribute("aria-busy"), "true");
      assert.deepEqual(await look(), rest);
      assert.equal(await focused(page), "button: Save");
      const [inside, around] = [await spinner.boundingBox(), await save.boundingBox()];
      assert.ok(inside !== null && around !== null && inside.x >= around.x && inside.x + inside.width <= around.x + around.width, "the spinner stands in the button");
      await late.release();
      await area(page, "Display name").getByText("Name saved.").waitFor();
      assert.equal(await spinner.count(), 0);
    } finally {
      await context.close();
    }
  });

  for (const after of ["sign-out", "deletion", "another sign-in"] as const) {
    test(`a name change that answers after a ${after} puts nothing back on the screen`, async () => {
      const account = await signedUpAccount(server, { displayName: "Bree" });
      const next = after === "another sign-in" ? await signedUpAccount(server, { displayName: "Corin" }) : null;
      const { context, page } = await open(PHONE, "/account", account.cookie);
      try {
        const late = holdAnswers(page, "**/api/account/name");
        await late.start();
        await (await opened(page, "Display name")).getByLabel("New name").fill("Bree of the Vale");
        await area(page, "Display name").getByRole("button", { name: "Save" }).tap();
        await late.next();

        if (after === "deletion") {
          await area(page, "Delete account").getByRole("button", { name: "Delete account" }).tap();
          await area(page, "Delete account").getByLabel("Current password").fill(PASSWORD);
          await area(page, "Delete account").getByRole("button", { name: "Delete my account" }).tap();
        } else {
          await page.getByRole("button", { name: "Account: Bree" }).tap();
          await page.getByRole("button", { name: "Sign out" }).tap();
        }
        await page.waitForURL(`${server.origin}/signin`);
        if (next) {
          await page.getByLabel("Email", { exact: true }).fill(next.email);
          await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
          await page.getByRole("button", { name: "Sign in" }).tap();
          await page.getByRole("button", { name: "Account: Corin" }).waitFor();
        }

        await late.release();
        // Long enough for the late answer to land and for a redirect it caused to run.
        await page.waitForTimeout(500);
        if (next) {
          await page.getByRole("button", { name: "Account: Corin" }).waitFor();
          assert.equal(await page.getByRole("button", { name: /^Account: Bree/ }).count(), 0, "the earlier account stays off the screen");
        } else {
          assert.equal(new URL(page.url()).pathname, "/signin");
          await page.getByRole("heading", { name: "Sign in" }).waitFor();
          assert.equal(await page.getByRole("button", { name: /^Account:/ }).count(), 0, "no account is back on the screen");
        }
      } finally {
        await context.close();
      }
    });
  }

  for (const after of ["sign-out", "another sign-in"] as const) {
    test(`a password change that answers over 2 minutes after a ${after} signs the rotated session out, leaving the device signed out`, async () => {
      const account = await signedUpAccount(server, { displayName: "Bree" });
      const next = after === "another sign-in" ? await signedUpAccount(server, { displayName: "Corin" }) : null;
      const { context, page } = await open(PHONE, "/account", account.cookie);
      try {
        const late = holdAnswers(page, "**/api/account/password");
        await late.start();
        await (await opened(page, "Password")).getByLabel("Current password").fill(PASSWORD);
        await area(page, "Password").getByLabel("New password").fill(NEW_PASSWORD);
        await area(page, "Password").getByRole("button", { name: "Change password" }).tap();
        await late.next();
        // The answer is so late that the token the change replaced no longer signs the session out (D-261129-40).
        await db.query("update auth_sessions s set rotated_at = now() - interval '3 minutes' from users u where u.id = s.user_id and u.email = $1", [account.email]);
        await page.getByRole("button", { name: "Account: Bree" }).tap();
        await page.getByRole("button", { name: "Sign out" }).tap();
        await page.waitForURL(`${server.origin}/signin`);
        if (next) {
          await page.getByLabel("Email", { exact: true }).fill(next.email);
          await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
          await page.getByRole("button", { name: "Sign in" }).tap();
          await page.getByRole("button", { name: "Account: Corin" }).waitFor();
        }
        // The sign-out went with the token the change replaced, so the rotated session is still live here.
        assert.equal(await liveSessions(account.email), 1);
        const signOuts: string[] = [];
        page.on("request", (req) => {
          if (req.method() === "DELETE" && new URL(req.url()).pathname === "/api/session") signOuts.push(req.url());
        });

        await late.release();
        // From Your campaigns, where the other sign-in landed, Sign in keeps the way back.
        await page.waitForURL(next ? `${server.origin}/signin?next=%2Fcampaigns` : `${server.origin}/signin`);
        await page.getByRole("heading", { name: "Sign in" }).waitFor();
        await page.waitForTimeout(500);
        assert.equal(signOuts.length, 1, "Sign out goes once more, and only once");
        assert.equal(await liveSessions(account.email), 0, "the session the late answer's cookie held is ended");
        assert.equal(await page.getByRole("button", { name: /^Account:/ }).count(), 0, "no account is on the screen");
        assert.deepEqual(
          (await context.cookies()).filter((c) => c.name.includes("hoard")).map((c) => c.name),
          [],
          "the browser holds no session cookie",
        );
      } finally {
        await context.close();
      }
    });
  }
});

describe("a sign-out that fails after a late password change", () => {
  // On Sign in the restored account goes on to Home, in the campaign
  // shell. Forgot password stays where it is, in the signed-out shell.
  for (const where of ["signin", "forgot"] as const) {
    test(`keeps the device signed in on screen, says why, and Sign out again signs it out, from ${where === "signin" ? "Sign in" : "Forgot password"}`, async () => {
      const account = await signedUpAccount(server, { displayName: "Bree" });
      const { context, page } = await open(PHONE, "/account", account.cookie);
      try {
        const late = holdAnswers(page, "**/api/account/password");
        await late.start();
        await (await opened(page, "Password")).getByLabel("Current password").fill(PASSWORD);
        await area(page, "Password").getByLabel("New password").fill(NEW_PASSWORD);
        await area(page, "Password").getByRole("button", { name: "Change password" }).tap();
        await late.next();
        // Late enough that the token the change replaced no longer signs the session out (D-261129-40).
        await db.query("update auth_sessions s set rotated_at = now() - interval '3 minutes' from users u where u.id = s.user_id and u.email = $1", [account.email]);
        await page.getByRole("button", { name: "Account: Bree" }).tap();
        await page.getByRole("button", { name: "Sign out" }).tap();
        await page.waitForURL(`${server.origin}/signin`);
        if (where === "forgot") {
          await page.getByRole("link", { name: "Forgot password?" }).tap();
          await page.waitForURL(`${server.origin}/forgot`);
          await page.getByRole("heading", { level: 1, name: "Forgot password" }).waitFor();
        }
        assert.equal(await liveSessions(account.email), 1);

        // The second sign-out, sent with the cookie the late answer sets, gets no answer.
        const refuse = (route: Route) => (route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback());
        await page.route("**/api/session", refuse);
        await late.release();
        const banner = page.getByRole("region", { name: "Still signed in" });
        await banner.getByText(`Signing out didn't finish, so this device is still signed in as ${account.email}. Can't reach the server. Check your connection and try again.`).waitFor();
        if (where === "signin") await page.getByRole("button", { name: "Account: Bree" }).waitFor();
        else assert.equal(new URL(page.url()).pathname, "/forgot", "the page stays, with the failure above it");
        assert.match(await focused(page), /^p: Signing out didn't finish/, "its words take focus");
        assert.equal(await liveSessions(account.email), 1, "the rotated session is still live, as the screen says");
        await layoutOk(page, PHONE, `sign-out-failed-${where}`);

        await banner.getByRole("button", { name: "Sign out" }).tap();
        await banner.getByText("Can't reach the server. Check your connection and try again.", { exact: true }).waitFor();
        await page.unroute("**/api/session", refuse);
        await banner.getByRole("button", { name: "Sign out" }).tap();
        await page.waitForURL(`${server.origin}/signin`);
        await page.getByRole("heading", { name: "Sign in" }).waitFor();
        assert.equal(await liveSessions(account.email), 0);
        assert.equal(await page.getByRole("region", { name: "Still signed in" }).count(), 0);
      } finally {
        await context.close();
      }
    });
  }
});

describe("a tab left open", () => {
  /** What the changes below would change: the account, and how many devices it is signed in on. */
  const stored = async (email: string) => (await db.query("select u.*, (select count(*) from auth_sessions s where s.user_id = u.id) as devices from users u where u.email = $1", [email])).rows;

  test("on the Account page does nothing for the account that signed in since, though both have one password, and stops (D-261223-615)", async () => {
    const [before, since] = [await signedUpAccount(server, { displayName: "Bree" }), await signedUpAccount(server, { displayName: "Since" })];
    for (const account of [before, since]) await signInCookie(server, account);
    const { context, page } = await open(PHONE, "/account", before.cookie);
    const press = (title: string, name: string) => area(page, title).getByRole("button", { name, exact: true }).tap();
    try {
      for (const [what, change] of Object.entries({
        password: async () => {
          await opened(page, "Password");
          await area(page, "Password").getByLabel("Current password").fill(PASSWORD);
          await area(page, "Password").getByLabel("New password").fill(NEW_PASSWORD);
          await press("Password", "Change password");
        },
        email: async () => {
          await opened(page, "Email");
          await area(page, "Email").getByLabel("New email").fill(newAddress());
          await area(page, "Email").getByLabel("Current password").fill(PASSWORD);
          await press("Email", "Change email");
        },
        devices: () => press("Signed-in devices", "Sign out all other devices"),
        delete: async () => {
          await press("Delete account", "Delete account");
          await area(page, "Delete account").getByLabel("Current password").fill(PASSWORD);
          await press("Delete account", "Delete my account");
        },
      })) {
        await useSession(context, server, before);
        await page.goto(`${server.origin}/account`);
        await waitForDevices(page, 2);
        const kept = await Promise.all([stored(since.email), stored(before.email)]);
        // The cookie changes under the tab, which hears nothing of it, as one that sleeps doesn't.
        await useSession(context, server, since);
        await change();
        await page.getByText("Another sign-in took over this device, so this page stopped. Reload to carry on.", { exact: true }).waitFor();
        assert.equal(await area(page, "Delete account").count(), 0, `${what}: nothing of the account before stays to be changed`);
        assert.deepEqual(await Promise.all([stored(since.email), stored(before.email)]), kept, what);
        assert.deepEqual([await stillSignedIn(server, since.cookie), await stillSignedIn(server, before.cookie)], [true, true], what);
      }
      await layoutOk(page, PHONE, "taken-over");
      await page.getByRole("button", { name: "Reload", exact: true }).tap();
      await page.getByRole("button", { name: "Account: Since" }).waitFor();
    } finally {
      await context.close();
    }
  });
});

describe("two tabs", () => {
  test("a sign-out in one tab while another tab's password change is in flight ends the rotated session (D-261129-40)", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page: changing } = await open(PHONE, "/account", account.cookie);
    try {
      const other = await context.newPage();
      await other.goto(`${server.origin}/account`);
      await other.getByRole("heading", { level: 1, name: "Account" }).waitFor();
      const late = holdAnswers(changing, "**/api/account/password");
      await late.start();
      await (await opened(changing, "Password")).getByLabel("Current password").fill(PASSWORD);
      await area(changing, "Password").getByLabel("New password").fill(NEW_PASSWORD);
      await area(changing, "Password").getByRole("button", { name: "Change password" }).tap();
      await late.next();

      // The other tab still holds the cookie the change replaced.
      await other.getByRole("button", { name: "Account: Bree" }).tap();
      await other.getByRole("button", { name: "Sign out" }).tap();
      await other.waitForURL(`${server.origin}/signin`);
      assert.equal(await liveSessions(account.email), 0, "the sign-out ended the session the change rotated");

      await late.release();
      // Its answer's cookie names no live session, so the tab's next ask, for the device list, finds it signed out.
      await changing.waitForURL(`${server.origin}/signin?next=%2Faccount`);
      assert.equal(await liveSessions(account.email), 0);
      await other.reload();
      await other.getByRole("heading", { name: "Sign in" }).waitFor();
    } finally {
      await context.close();
    }
  });
});

for (const size of WIDTHS) {
  describe(`the Account page at ${size.width} px`, () => {
    test("its areas, a long device label and the longest local part, its refusals, and Delete account's confirm step", async () => {
      const account = await signedUpAccount(server, { email: newAddress("a".repeat(55)), displayName: "Corin Ashgrove of the Long Name Guild" });
      await longLabelDevice(account);
      const { context, page } = await open(size, "/account", account.cookie);
      try {
        assert.equal(await devicesListed(page), 2);
        await layoutOk(page, size, "account");

        const passwordArea = await opened(page, "Password");
        await passwordArea.getByLabel("Current password").fill("not-the-password-at-all");
        await passwordArea.getByLabel("New password").fill(NEW_PASSWORD);
        await passwordArea.getByRole("button", { name: "Change password" }).click();
        await passwordArea.getByText("That isn't your current password.").first().waitFor();
        await layoutOk(page, size, "account-wrong-password");

        const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
        const checks = async () => (await db.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [`reauth:try:${rows[0]!.id}`])).rows[0]!.n;
        assert.equal(await checks(), 1, "the wrong password took one check");
        await passwordArea.getByLabel("Current password").fill(PASSWORD);
        // 14 letters, and 15 code points as typed that NFC makes 14: refused in the page, so no check is spent.
        for (const short of ["short", "otter-lantern-", "e\u0301" + "abcdefghijklm"]) {
          await passwordArea.getByLabel("New password").fill(short);
          await passwordArea.getByRole("button", { name: "Change password" }).click();
          await passwordArea.getByText("Use at least 15 characters.").first().waitFor();
          assert.equal(await focusedId(page), "newPassword");
        }
        assert.equal(await checks(), 1, "a short new password spends no check of the current one");

        await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 30)", [`reauth:try:${rows[0]!.id}`]);
        await passwordArea.getByLabel("New password").fill(NEW_PASSWORD);
        await passwordArea.getByRole("button", { name: "Change password" }).click();
        // This server has no email, so its way out is the person who runs it, never Forgot password.
        await passwordArea.getByText("Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or ask the person who runs this server to reset your password.").waitFor();
        await layoutOk(page, size, "account-slowed");

        await (await opened(page, "Display name")).getByLabel("New name").fill("");
        await area(page, "Display name").getByRole("button", { name: "Save" }).click();
        await area(page, "Display name").getByText("Use 1 to 40 characters, at least one of them visible.").first().waitFor();

        await area(page, "Delete account").getByRole("button", { name: "Delete account" }).click();
        await area(page, "Delete account").getByRole("button", { name: "Delete my account" }).waitFor();
        await layoutOk(page, size, "account-delete-confirm");
        await area(page, "Delete account").getByRole("button", { name: "Cancel" }).click();
        await area(page, "Delete account").getByRole("button", { name: "Delete account" }).waitFor();
      } finally {
        await context.close();
      }
    });

    test("Change email without email: the same address, a taken one, then the change made at once, signing the other device out", async () => {
      const holder = await signedUpAccount(server, { email: newAddress("a".repeat(55)) });
      const account = await signedUpAccount(server, { email: newAddress("a".repeat(55)), displayName: "Corin Ashgrove of the Long Name Guild" });
      const elsewhere = await signInCookie(server, account);
      const { context, page } = await open(size, "/account", account.cookie);
      const emailArea = area(page, "Email");
      const ask = async (to: string) => {
        await openLine(emailArea);
        await emailArea.getByLabel("New email").fill(to);
        await emailArea.getByLabel("Current password").fill(PASSWORD);
        await emailArea.getByRole("button", { name: "Change email" }).click();
      };
      try {
        assert.equal(await devicesListed(page), 2);
        await ask(` ${account.email.toUpperCase()}`);
        await emailArea.getByText("That's already your email address.").first().waitFor();
        await layoutOk(page, size, "account-email-same-no-email");

        await ask(holder.email);
        await emailArea.getByText("That email already has an account.").first().waitFor();
        assert.equal(await focusedId(page), "newEmail");
        await layoutOk(page, size, "account-email-taken");

        const to = newAddress("a".repeat(55));
        await ask(to);
        await emailArea.getByText("Email changed. Every other device is signed out.").waitFor();
        await emailArea.getByText(to, { exact: true }).waitFor();
        assert.equal(await page.getByText(/^Waiting for you to confirm/).count(), 0, "nothing waits on a server without email");
        await waitForDevices(page, 1);
        await layoutOk(page, size, "account-email-changed");
        assert.equal(await stillSignedIn(server, elsewhere), false);
        assert.equal(await stillSignedIn(server, account.cookie), true);
      } finally {
        await context.close();
      }
    });
  });
}

describe("the pages' console", () => {
  test("no page logged an error or a warning, a Trusted Types or CSP refusal included", () => {
    // Chrome logs every answer of 400 or more as a failed resource, such as a refused password, which these pages expect.
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
