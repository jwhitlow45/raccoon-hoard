import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { startOidcProvider, type OidcProvider, type Person } from "../server/fixtures/oidcProvider.ts";
import { admin, clearLoopbackLimits, emailedAccount, makeInvite, newAddress, PASSWORD, signedUpAccount, signInCookie, stillSignedIn, useSession, visitorIp, type TestAccount } from "./accounts.ts";
import { longCampaignName, newCampaign, newInvite } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, openLine, pastDoubleTap, SHOT_DIR, Shots, sleep, spotOf, standsAt, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * Single sign-on in the browser (docs/design/sso.md, sections 9 and 10):
 * signing in, linking and confirming with the test provider, each question
 * and failure, a reload while a question waits with an invite held, `/sso`
 * opened with nothing to finish, and passwords turned off. The provider
 * runs at `127.0.0.1` beside the app at `localhost`, so it is another site
 * and no `Strict` cookie comes along on the return. Every screen is laid
 * out at 320, 360, 390, 768 and 1,280 px with a provider's name of 40
 * characters and a label of 200 (axe-core is not a dependency of this
 * app, so the checks here and the roles and names each step finds its
 * controls by stand in for it).
 */

const DESK = { width: 1280, height: 800, phone: false } as const;
const PHONE = { width: 390, height: 844, phone: true } as const;
const WIDTHS = [{ width: 320, height: 640, phone: true }, { width: 360, height: 740, phone: true }, PHONE, { width: 768, height: 1024, phone: false }, DESK] as const;
type Size = (typeof WIDTHS)[number];
const LONG_NAME = "The Lantern Guild's Shared Sign-in Porch";
const UNBROKEN_NAME = "LanternGuildsSharedSigninPorches.example";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
const EXPIRED = "That took too long, or was started somewhere else. Try again.";

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let provider: OidcProvider;
let closeProvider: () => Promise<void>;
let server: Server;
let browser: Browser;
let db: pg.Pool;
let mailDir: string;
const consoles: ConsoleWatch[] = [];

/** The settings of a server with the test provider. */
const settings = (env: Record<string, string> = {}): Record<string, string> => ({
  OIDC_ISSUER: provider.issuer,
  OIDC_CLIENT_ID: provider.clientId,
  OIDC_CLIENT_SECRET: provider.clientSecret ?? "",
  OIDC_PROVIDER_NAME: "Example ID",
  TRUST_CF_CONNECTING_IP: "1",
  ...env,
});

before(async () => {
  mailDir = mkdtempSync(path.join(tmpdir(), "hoard-e2e-sso-"));
  ({ provider, close: closeProvider } = await startOidcProvider());
  db = new pg.Pool({ connectionString: DATABASE_URL });
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await closeProvider?.();
  await db?.end();
  rmSync(mailDir, { recursive: true, force: true });
});

/** The tests of one server, whose settings are its own. */
function served(name: string, env: Record<string, string>, tests: () => void): void {
  describe(name, () => {
    before(async () => {
      server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: settings(env) });
    });
    // Once the server has run the schema, and before each test, for the requests a test makes itself, from this one address.
    beforeEach(clearLoopbackLimits);
    after(() => server?.stop());
    tests();
  });
}

type Who = Person & { label: string };

/** Whoever signs in at the provider from now on: a new person, with the label they are shown by. */
function person(over: Partial<Person> = {}): Who {
  const tag = randomUUID().slice(0, 8);
  const next = { sub: randomUUID(), name: `Bree ${tag}`, preferred_username: `bree-${tag}`, email: newAddress("bree"), email_verified: true, ...over };
  provider.person = next;
  provider.lies = {};
  provider.signedInAt = Math.floor(Date.now() / 1_000);
  return { ...next, label: next.preferred_username ?? next.name ?? next.sub };
}

/** Runs `use` on a page of its own, and closes it whatever happens. Each has a client address of its own, since the pages of a minute together pass one address's 120 requests. */
async function on(size: Size, at: string, account: Pick<TestAccount, "cookie"> | undefined, use: (page: Page, context: BrowserContext, ip: string) => Promise<void>): Promise<void> {
  const ip = visitorIp();
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, extraHTTPHeaders: { "cf-connecting-ip": ip } });
  try {
    if (account) await useSession(context, server, account);
    const page = await context.newPage();
    const watch = new ConsoleWatch();
    watch.attach(page);
    consoles.push(watch);
    await page.goto(server.origin + at);
    await page.locator("section, header").first().waitFor();
    await use(page, context, ip);
  } finally {
    await context.close();
  }
}

type Told = (event: unknown) => void;
type StorageChange = { key: string | null; newValue: string | null; stopImmediatePropagation(): void };
type LateTab = {
  heardEarly?: boolean;
  Storage: { prototype: { getItem(key: string): string | null } };
  BroadcastChannel: { prototype: object };
  StorageEvent: new (type: string, init: { key: string | null; newValue: string | null }) => unknown;
  addEventListener(type: string, listener: (event: StorageChange) => void): void;
  dispatchEvent(event: unknown): void;
};

/**
 * Keeps what storage says of the device's sign-in from a tab until it has
 * heard the first message on a channel, so the message comes first. Runs
 * in the page before the app, on a device nobody has signed in to yet, and
 * names nothing outside itself.
 */
function storageComesLate(): void {
  const tab = globalThis as unknown as LateTab;
  const keys = ["hoard.epoch", "hoard.ended"];
  const waiting: StorageChange[] = [];
  const { getItem } = tab.Storage.prototype;
  tab.Storage.prototype.getItem = function (key) {
    return !tab.heardEarly && keys.includes(key) ? null : getItem.call(this, key);
  };
  tab.addEventListener("storage", (event) => {
    if (tab.heardEarly || !keys.includes(event.key ?? "")) return;
    event.stopImmediatePropagation();
    waiting.push(event);
  });
  const onmessage = Object.getOwnPropertyDescriptor(tab.BroadcastChannel.prototype, "onmessage")!;
  Object.defineProperty(tab.BroadcastChannel.prototype, "onmessage", {
    configurable: true,
    set(this: object, told: Told) {
      onmessage.set!.call(this, (event: unknown) => {
        told(event);
        tab.heardEarly = true;
        for (const { key, newValue } of waiting.splice(0)) tab.dispatchEvent(new tab.StorageEvent("storage", { key, newValue }));
      });
    },
  });
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `sso-${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** How far below the middle of its button the words of one row sit, in px. */
const wordsLow = (at: Locator) =>
  at.evaluate((el) => {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const [words, box] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
    return words.top + words.height / 2 - (box.top + box.height / 2);
  });
const button = (at: Page | Locator, name: string | RegExp) => at.getByRole("button", { name, exact: true });
const said = (at: Page | Locator, text: string) => at.getByText(text, { exact: true }).first().waitFor();
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
/** One line of Account, opened. */
async function opened(page: Page, name: string): Promise<Locator> {
  const line = card(page, name);
  await openLine(line);
  return line;
}
/** With every line of Account open, no ID stands twice, and each **Confirm with** is described by the words of its own line. */
async function oneOfEachId(page: Page, words: string): Promise<void> {
  // Delete account's too, whose button is no heading.
  for (const shut = page.locator('main [aria-expanded="false"]'); (await shut.count()) > 0; ) await shut.first().click();
  const found = await page.evaluate(() => {
    type El = { id: string; textContent: string | null; getAttribute(name: string): string | null };
    const { document } = globalThis as unknown as { document: { querySelectorAll(of: string): Iterable<El>; getElementById(id: string): El | null } };
    const ids = [...document.querySelectorAll("[id]")].map((el) => el.id);
    const confirms = [...document.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("Confirm with"));
    return { twice: ids.filter((id, i) => ids.indexOf(id) !== i), described: confirms.map((b) => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent) };
  });
  assert.deepEqual(found.twice, []);
  assert.deepEqual([...new Set(found.described)], [words]);
}
/** What a line of Account says while it is shut. */
const holds = (line: Locator, value: string) => line.getByRole("heading").getByText(value, { exact: true }).waitFor();
/** At the provider's own page, the person agrees or cancels there. */
async function atProvider(page: Page, choice: "agree" | "cancel" = "agree"): Promise<void> {
  await page.getByRole("heading", { name: "Test provider" }).waitFor();
  await page.locator(`#${choice}`).click();
}
/** The words of the element that has focus. */
const focused = (page: Page) => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent?.trim());
/** Tabs to the control and presses it, as somebody with a keyboard alone does. */
async function byKeyboard(page: Page, control: Locator): Promise<void> {
  await control.waitFor();
  for (let tabs = 0; tabs < 60; tabs++) {
    if (await control.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement)) return page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
  }
  assert.fail("no Tab reaches the control");
}

async function idOf(email: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [email]);
  assert.ok(rows[0], `no account at ${email}`);
  return rows[0].id;
}
async function linked(email: string, who: Who): Promise<void> {
  await db.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, $4)", [provider.issuer, who.sub, await idOf(email), who.label]);
}
async function linksOf(email: string): Promise<string[]> {
  return (await db.query<{ subject: string }>("select subject from sso_identities where user_id = $1", [await idOf(email)])).rows.map((row) => row.subject);
}
/** An account as the provider makes one, so it has no password. */
async function withoutPassword(who: Who): Promise<TestAccount> {
  const account = await signedUpAccount(server);
  await db.query("update users set password_hash = null where id = $1", [await idOf(account.email)]);
  await linked(account.email, who);
  return account;
}
/** The path of a reset link the owner prints. */
async function resetPath(email: string, env: Record<string, string>): Promise<string> {
  const line = (await admin(server, ["reset-link", email], env)).split("\n").find((l) => l.includes("/reset#token="));
  assert.ok(line, "reset-link prints a link");
  return line.trim().slice(server.origin.length);
}

served("with passwords on", {}, () => {
  test("link by mouse, sign out, sign in at the provider and unlink", async () => {
    const account = await signedUpAccount(server);
    const other = await signInCookie(server, account);
    const who = person();
    await on(DESK, "/account", account, async (page) => {
      await holds(card(page, "Single sign-on"), "Not linked");
      const sso = await opened(page, "Single sign-on");
      await said(sso, "Sign in with Example ID instead of a password. Your password keeps working too.");
      await layoutOk(page, DESK, "line-not-linked");
      await button(sso, "Link Example ID").click();
      await said(sso, "Enter your password.");
      await sso.getByLabel("Current password").fill("not-the-password-at-all");
      await button(sso, "Link Example ID").click();
      await said(sso, "That isn't your current password.");
      await sso.getByLabel("Current password").fill(account.password);
      await button(sso, "Link Example ID").click();
      await atProvider(page);

      await page.getByRole("heading", { name: `Link ${who.label} to this account?` }).waitFor();
      assert.equal(await focused(page), `Link ${who.label} to this account?`, "the question takes the focus after the return");
      assert.equal(new URL(page.url()).hash, "", "nothing of the return stays in the address");
      for (const text of [account.email, who.email!, "Someone else? Sign out at Example ID first."]) await said(page, text);
      assert.deepEqual(await linksOf(account.email), [], "nothing is linked before the answer");
      await layoutOk(page, DESK, "question-link");
      await button(page, "Link").click();
      await page.waitForURL(`${server.origin}/account`);
      await said(sso, "Linked. You can now sign in with Example ID.");
      assert.equal(await focused(page), "Linked. You can now sign in with Example ID.");
      await said(sso, `Linked to ${who.label} on Example ID.`);
      await holds(sso, who.label);
      assert.equal(await button(sso, "Unlink").count(), 0, "what was done stands alone until the line is opened again");
      assert.equal(await stillSignedIn(server, other), true, "linking ends no session");
      await layoutOk(page, DESK, "line-linked");

      await button(page, `Account: ${account.displayName}`).click();
      await button(page, "Sign out").click();
      await page.waitForURL(`${server.origin}/signin`);
      await said(page, "You may still be signed in to Example ID.");
      await layoutOk(page, DESK, "sign-in-after-sign-out");
      await page.goto(`${server.origin}/signin?next=%2Faccount`);
      await button(page, "Sign in with Example ID").click();
      await atProvider(page);
      await page.waitForURL(`${server.origin}/account`);

      await holds(sso, who.label);
      await openLine(sso);
      assert.equal(await sso.getByLabel("Current password").evaluate((el) => el === el.ownerDocument.activeElement), false, "who only looks at who is linked gets no keyboard over it");
      await page.getByRole("button", { name: "Unlink", description: "Unlinking signs out your other devices.", exact: true }).waitFor();
      for (const text of [`Linked to ${who.label} on Example ID.`, "Unlinking signs out your other devices."]) await said(sso, text);
      await layoutOk(page, DESK, "line-unlink");
      await button(sso, "Unlink").click();
      await said(sso, "Enter your password.");
      assert.equal(await sso.getByLabel("Current password").evaluate((el) => el === el.ownerDocument.activeElement), true, "the red button needs the password first");
      await sso.getByLabel("Current password").fill(`not ${account.password}`);
      await button(sso, "Unlink").click();
      await said(sso, "That isn't your current password.");
      await sso.getByLabel("Current password").fill(account.password);
      await button(sso, "Unlink").click();
      await said(sso, "Unlinked. Sign in with your password from now on.");
      assert.equal(await focused(page), "Unlinked. Sign in with your password from now on.");
      await holds(sso, "Not linked");
      assert.equal(await button(sso, "Link Example ID").count(), 0, "Link never comes up where Unlink was");
      await sso.getByRole("heading").getByRole("button").click();
      await openLine(sso);
      await said(sso, "Sign in with Example ID instead of a password. Your password keeps working too.");
      assert.equal(await sso.getByText("Unlinked. Sign in with your password from now on.").count(), 0);
      assert.equal(await stillSignedIn(server, other), false, "unlinking ends every other session");
      assert.deepEqual(await linksOf(account.email), []);
    });
  });

  test("a friend who signs a linked person out on Sign up is told that the provider may still know them", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree Tealeaf" });
    await linked(account.email, person());
    const invite = (await makeInvite(server)).slice(server.origin.length);
    await on(PHONE, invite, account, async (page) => {
      await page.getByText("You're signed in as Bree Tealeaf").waitFor();
      const asked: string[] = [];
      page.on("request", (req) => void (req.url().includes("/api/") && asked.push(`${req.method()} ${new URL(req.url()).pathname}`)));
      await button(page, "Sign out").tap();
      await said(page, "You may still be signed in to Example ID.");
      assert.equal(await focused(page), "You may still be signed in to Example ID.");
      assert.equal(asked[0], "DELETE /api/session", "nothing is asked before the sign-out");
      const [words, provider] = [await page.getByText("You may still be signed in to Example ID.").boundingBox(), await button(page, "Sign in with Example ID").boundingBox()];
      assert.ok(words!.y + words!.height <= provider!.y, "the words come before the button they are about");
      await layoutOk(page, PHONE, "sign-up-after-sign-out");
    });
  });

  test("sign in, link and confirm by keyboard alone", async () => {
    const account = await signedUpAccount(server);
    const who = person();
    await on(DESK, "/account", account, async (page) => {
      const sso = card(page, "Single sign-on");
      await byKeyboard(page, sso.getByRole("heading").getByRole("button"));
      await page.keyboard.type(account.password);
      await page.keyboard.press("Enter");
      await byKeyboard(page, page.locator("#agree"));
      await page.getByRole("heading", { name: `Link ${who.label} to this account?` }).waitFor();
      // The outcome takes the focus before the server has said with whom the account is linked.
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route("**/api/account/sso", async (route) => {
        await held;
        await route.continue();
      });
      await byKeyboard(page, button(page, "Link"));
      await said(sso, "Linked. You can now sign in with Example ID.");
      await waitFor("the focus on the outcome", async () => (await focused(page)) === "Linked. You can now sign in with Example ID.");
      answer();
      await said(sso, `Linked to ${who.label} on Example ID.`);
      assert.equal(await focused(page), "Linked. You can now sign in with Example ID.");
    });
    await on(DESK, "/signin", undefined, async (page) => {
      await byKeyboard(page, button(page, "Sign in with Example ID"));
      await byKeyboard(page, page.locator("#agree"));
      await page.waitForURL(`${server.origin}/campaigns`);
    });
    await db.query("update users set password_hash = null where email = $1", [account.email]);
    await on(DESK, "/account", account, async (page) => {
      const email = card(page, "Email");
      await byKeyboard(page, email.getByRole("heading").getByRole("button"));
      await byKeyboard(page, button(email, "Confirm with Example ID"));
      await byKeyboard(page, page.locator("#agree"));
      await said(email, "Confirmed. Make this change within 5 minutes.");
      assert.equal(await focused(page), "Confirmed. Make this change within 5 minutes.");
      const next = newAddress("moved");
      await page.keyboard.press("Tab");
      await page.keyboard.type(next);
      await page.keyboard.press("Enter");
      await said(email, "Email changed. Every other device is signed out.");
      await said(email, next);
      await button(email, "Confirm with Example ID").waitFor();
    });
  });

  test("cancelling a link's question goes back to the line, and a cancelled trip says so there", async () => {
    const account = await signedUpAccount(server);
    person();
    await on(PHONE, "/account", account, async (page) => {
      const sso = await opened(page, "Single sign-on");
      const start = async (choice: "agree" | "cancel") => {
        await sso.getByLabel("Current password").fill(account.password);
        await button(sso, "Link Example ID").tap();
        await atProvider(page, choice);
      };
      await start("agree");
      await button(page, "Cancel").tap();
      await page.waitForURL(`${server.origin}/account`);
      await button(sso, "Link Example ID").waitFor();
      assert.match((await focused(page)) ?? "", /^Single sign-on/, "the focus is on the line that sent them there");
      await start("cancel");
      await page.waitForURL(`${server.origin}/account`);
      await said(sso, "Linking was cancelled.");
      assert.equal(await focused(page), "Linking was cancelled.");
      assert.deepEqual(await linksOf(account.email), []);
    });
  });

  test("a second tap on what comes up under the question's Cancel, or under the line's Try again, does nothing", async () => {
    person();
    await on(PHONE, "/signin", undefined, async (page) => {
      const provided = button(page, "Sign in with Example ID");
      await provided.tap();
      await atProvider(page);
      const cancel = button(page, "Cancel");
      const first = await spotOf(cancel);
      await holdClock(page);
      await page.touchscreen.tap(first.x, first.y);
      await standsAt(provided, first);
      await page.touchscreen.tap(first.x, first.y);
      await sleep(300);
      assert.equal(page.url(), `${server.origin}/signin`);
      assert.equal(await provided.getAttribute("aria-busy"), null);
      await pastDoubleTap(page);
      await provided.tap();
      await page.getByRole("heading", { name: "Test provider" }).waitFor();
    });

    const account = await signedUpAccount(server);
    await on(PHONE, "/signin", undefined, async (page, context) => {
      await context.route("**/api/account/sso", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) }));
      await useSession(context, server, account);
      await page.goto(`${server.origin}/account`);
      const sso = await opened(page, "Single sign-on");
      const again = button(sso, "Try again");
      await again.waitFor();
      await context.unroute("**/api/account/sso");
      const first = await spotOf(again);
      await holdClock(page);
      await page.touchscreen.tap(first.x, first.y);
      const field = sso.getByLabel("Current password");
      await standsAt(field, first);
      await page.touchscreen.tap(first.x, first.y);
      assert.equal(await field.evaluate((el) => el === el.ownerDocument.activeElement), false);
      await pastDoubleTap(page);
      await field.tap();
      assert.equal(await field.evaluate((el) => el === el.ownerDocument.activeElement), true);
    });
  });

  test("a person another account has, and an account linked from another tab meanwhile, are told in the line", async () => {
    const [account, holder] = [await signedUpAccount(server), await signedUpAccount(server)];
    const who = person();
    await linked(holder.email, who);
    await on(PHONE, "/account", account, async (page) => {
      const sso = await opened(page, "Single sign-on");
      await sso.getByLabel("Current password").fill(account.password);
      await button(sso, "Link Example ID").tap();
      await atProvider(page);
      await said(sso, `${who.label} is already linked to another account here. Sign in with Example ID to use that one.`);
      await layoutOk(page, PHONE, "line-taken");
      await linked(account.email, person());
      await sso.getByLabel("Current password").fill(account.password);
      await button(sso, "Link Example ID").tap();
      // The words outlast the form they answered, which the other one replaces.
      await button(sso, "Unlink").waitFor();
      await said(sso, "This account is already linked. Unlink it first.");
      assert.equal(await focused(page), "This account is already linked. Unlink it first.");
    });
  });

  test("a new person without an invite is told where to get one, and one with an account goes to it", async () => {
    const who = person();
    await on(PHONE, "/signin", undefined, async (page) => {
      await layoutOk(page, PHONE, "sign-in");
      const [theirs, ours] = [await wordsLow(button(page, "Sign in with Example ID")), await wordsLow(button(page, "Sign in"))];
      assert.ok(Math.abs(theirs - ours) < 0.5, `the provider's button has its words ${theirs} px below its middle, and Sign in ${ours}`);
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, `No account here is linked to ${who.label}.`);
      await said(page, "To make a new one, ask whoever runs this server for an invite.");
      assert.equal(await button(page, "Make a new account").count(), 0);
      await layoutOk(page, PHONE, "question-new-no-invite");
      const account = await signedUpAccount(server);
      await button(page, "I already have an account").tap();
      await page.waitForURL(`${server.origin}/signin?next=%2Faccount`);
      await said(page, "Sign in with your password, then link Example ID in your account.");
      await page.getByLabel("Email", { exact: true }).fill(account.email);
      await page.getByLabel("Password", { exact: true }).fill(account.password);
      await button(page, "Sign in").tap();
      await page.waitForURL(`${server.origin}/account`);
      // The line stands open, since Sign in said to link there.
      await button(card(page, "Single sign-on"), "Link Example ID").waitFor();
    });
  });

  test("a question outlasts a reload with the invite it holds, which makes the account, once", async () => {
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const who = person();
    await on(PHONE, invite, undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await button(page, "Make a new account").waitFor();
      assert.equal(await page.getByLabel("Display name").inputValue(), who.name);
      await said(page, `It will use ${who.email}.`);
      await layoutOk(page, PHONE, "question-new");
      await page.reload();
      await said(page, `No account here is linked to ${who.label}.`);
      await page.getByLabel("Display name").fill("");
      await button(page, "Make a new account").tap();
      await said(page, "Use 1 to 40 characters, at least one of them visible.");
      await page.getByLabel("Display name").fill("Bree Tealeaf");
      await button(page, "Make a new account").tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await button(page, "Account: Bree Tealeaf").waitFor();
      assert.deepEqual(await linksOf(who.email!), [who.sub]);
      assert.equal(await page.evaluate(() => (globalThis as unknown as { sessionStorage: { getItem(key: string): string | null } }).sessionStorage.getItem("hoard.sso")), null, "nothing of the trip is left in the tab");
      await page.goto(`${server.origin}/account`);
      await said(await opened(page, "Single sign-on"), "It's the only way into this account. Set a password to unlink it.");
      await layoutOk(page, PHONE, "account-no-password");
    });
    await on(PHONE, invite, undefined, async (page) => said(page, "This invite no longer works. Ask the person who sent it for a new one."));
  });

  test("a campaign invite follows the trip: a new person joins with it, and a linked one gets its Join campaign", async () => {
    const dm = await signedUpAccount(server);
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const at = new URL((await newInvite(server, dm, campaign.id)).link);
    const invite = at.pathname + at.hash;
    person();
    await on(PHONE, invite, undefined, async (page) => {
      await page.getByRole("link", { name: "Sign up to join" }).tap();
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, "Sign up to join Lanterns of Vel.");
      await button(page, "Make a new account").tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}`);
    });
    const member = await signedUpAccount(server);
    await linked(member.email, person());
    await on(PHONE, invite, undefined, async (page) => {
      await page.getByRole("link", { name: "Sign in to join" }).tap();
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await page.waitForURL(`${server.origin}/join`);
      await button(page, "Join campaign").tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}`);
    });
    // Cancelling the trip or its question gives the invite back too.
    person();
    await on(PHONE, invite, undefined, async (page) => {
      await page.getByRole("link", { name: "Sign up to join" }).tap();
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page, "cancel");
      await said(page, "Signing in with Example ID was cancelled.");
      assert.equal(await focused(page), "Signing in with Example ID was cancelled.", "a failure takes the focus after the return");
      await layoutOk(page, PHONE, "cancelled");
      await button(page, "Try again").tap();
      await atProvider(page);
      await button(page, "Cancel").tap();
      await page.waitForURL(`${server.origin}/signup`);
      await said(page, "Sign up to join Lanterns of Vel.");
    });
  });

  test("Use another account asks again, says when it is the same person, and leaves no question behind it that would expire", async () => {
    const who = person();
    await on(PHONE, "/signin", undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await button(page, "Use another Example ID account").tap();
      await page.getByRole("heading", { name: "Test provider" }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("prompt"), "select_account");
      await page.locator("#agree").click();
      await said(page, `Still ${who.label}. Sign out of Example ID in this browser, or wait a minute, then try again.`);
      assert.equal(await focused(page), "Sign in with Example ID", "the question's heading takes the focus after the return");
      await layoutOk(page, PHONE, "question-new-still");
      await button(page, "Use another Example ID account").tap();
      await page.getByRole("heading", { name: "Test provider" }).waitFor();
      await page.goBack();
      await said(page, EXPIRED);
      const next = person();
      await button(page, "Try again").tap();
      await atProvider(page);
      await said(page, `No account here is linked to ${next.label}.`);
      assert.equal(await page.getByText("Still ", { exact: false }).count(), 0);
    });
    // Whoever came to join a campaign still gets there after Back.
    const dm = await signedUpAccount(server);
    const { link } = await newInvite(server, dm, (await newCampaign(server, dm, "Lanterns of Vel")).id);
    const invite = link.slice(server.origin.length);
    person();
    await on(PHONE, invite, undefined, async (page) => {
      await page.getByRole("link", { name: "Sign up to join" }).tap();
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await button(page, "Use another Example ID account").tap();
      await page.getByRole("heading", { name: "Test provider" }).waitFor();
      await page.goBack();
      await said(page, EXPIRED);
      await page.getByRole("link", { name: "Back to Sign up" }).waitFor();
      const member = await signedUpAccount(server);
      await linked(member.email, person());
      await button(page, "Try again").tap();
      await atProvider(page);
      await page.waitForURL(`${server.origin}/join`);
      await button(page, "Join campaign").waitFor();
    });
  });

  test("a stopped Use another account offers Try again and Cancel, and no answer to the question it ended", async () => {
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const going = "Going to Example ID… If its page doesn't open, try again.";
    for (const how of ["Cancel", "stop"]) {
      for (const size of how === "Cancel" ? [PHONE] : [PHONE, DESK]) {
        const who = person();
        await on(size, invite, undefined, async (page) => {
          await button(page, "Sign in with Example ID").click();
          await atProvider(page);
          const another = button(page, "Use another Example ID account");
          await another.waitFor();
          let asked = 0;
          await page.route(`${provider.issuer}/**`, () => void asked++);
          // Playwright waits for a load that is under way before it touches the page, so the page acts itself, half a second into it.
          await page.evaluate(([words, how]) => {
            type Pressed = { textContent: string | null; click(): void };
            const page = globalThis as unknown as { document: { body: { textContent: string }; querySelectorAll(of: string): Iterable<Pressed> }; setTimeout(run: () => void, ms: number): void; stop(): void };
            const act = () => (how === "stop" ? page.stop() : [...page.document.querySelectorAll("button")].find((b) => b.textContent === how)?.click());
            const watch = () => (page.document.body.textContent.includes(words!) ? page.setTimeout(act, 500) : page.setTimeout(watch, 20));
            watch();
          }, [going, how]);
          await another.click({ noWaitAfter: true });
          if (how === "Cancel") {
            await button(page, "Sign in with Example ID").waitFor();
            assert.deepEqual([page.url(), asked], [`${server.origin}/signup`, 1], "the load had begun, and was stopped");
            return;
          }
          await page.waitForTimeout(900);
          await said(page, going);
          assert.equal(await focused(page), going);
          assert.deepEqual([page.url(), asked, await button(page, /account$/).count(), await page.getByText(who.label).count()], [`${server.origin}/sso`, 1, 0, 0]);
          await layoutOk(page, size, "on-the-way");
          await page.unroute(`${provider.issuer}/**`);
          await button(page, "Try again").click();
          await atProvider(page);
          await said(page, `Still ${who.label}. Sign out of Example ID in this browser, or wait a minute, then try again.`);
          await button(page, "Make a new account").waitFor();
        });
      }
    }
  });

  test("Back to the page a trip began on, then Forward, still ends at the question with the invite", async () => {
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const who = person();
    await on(PHONE, invite, undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await page.getByRole("heading", { name: "Test provider" }).waitFor();
      await page.goBack();
      await button(page, "Sign in with Example ID").waitFor();
      await page.goForward();
      await atProvider(page);
      await said(page, `No account here is linked to ${who.label}.`);
      await button(page, "Make a new account").tap();
      await page.waitForURL(`${server.origin}/campaigns`);
    });
  });

  test("a sign-out in another tab ends this one's question and its way to the provider, and says that the provider may still know the person", async () => {
    const account = await signedUpAccount(server);
    await linked(account.email, person());
    const who = person();
    await on(PHONE, (await makeInvite(server)).slice(server.origin.length), undefined, async (asking, context) => {
      await button(asking, "Sign in with Example ID").tap();
      await atProvider(asking);
      await said(asking, `No account here is linked to ${who.label}.`);

      const leaving = await context.newPage();
      await leaving.goto(`${server.origin}/signin`);
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await leaving.route("**/api/sso/start", async (route) => {
        await held;
        await route.continue();
      });
      const provided = button(leaving, "Sign in with Example ID");
      await provided.tap();
      await leaving.locator('button[aria-busy="true"]').waitFor();

      const other = await context.newPage();
      await other.goto(`${server.origin}/signin`);
      await other.getByLabel("Email").fill(account.email);
      await other.getByLabel("Password").fill(account.password);
      await button(other, "Sign in").tap();
      await button(other, /^Account: /).tap();
      await button(other, "Sign out").tap();
      await other.waitForURL(`${server.origin}/signin`);

      await said(asking, EXPIRED);
      assert.equal(await asking.getByText(who.label).count(), 0);
      await said(leaving, "You may still be signed in to Example ID.");
      assert.equal(await leaving.locator('button[aria-busy="true"]').count(), 0, "its button is free again");
      const started = leaving.waitForResponse("**/api/sso/start");
      answer();
      await started;
      await leaving.waitForTimeout(300);
      assert.equal(leaving.url(), `${server.origin}/signin`, "the start that answers late takes nobody anywhere");
      await provided.tap();
      await atProvider(leaving);
      await said(leaving, `No account here is linked to ${who.label}.`);
    });
  });

  test("a sign-out in another tab while the server still finishes this one's trip leaves nobody signed in", async () => {
    const who = person();
    await linked((await signedUpAccount(server)).email, who);
    const sessions = async () => (await db.query("select s.id from auth_sessions s join sso_identities i using (user_id) where i.subject = $1", [who.sub])).rows;
    const before = await sessions();
    const other = await signedUpAccount(server);
    await on(PHONE, "/signin", other, async (tab, context) => {
      const coming = await context.newPage();
      // Sign in sends somebody signed in on, so the trip begins without them.
      await context.clearCookies({ name: "hoard" });
      await coming.goto(`${server.origin}/signin`);
      await button(coming, "Sign in with Example ID").tap();
      await coming.getByRole("heading", { name: "Test provider" }).waitFor();
      await useSession(context, server, other);
      await tab.goto(`${server.origin}/campaigns`);
      await button(tab, /^Account: /).tap();
      await provider.whileAsked(
        "/token",
        async () => {
          const finished = coming.waitForResponse("**/api/sso/finish");
          await coming.locator("#agree").click();
          return finished;
        },
        async () => {
          await button(tab, "Sign out").tap();
          await tab.waitForURL(`${server.origin}/signin`);
        },
      );
      await said(coming, EXPIRED);
      await coming.waitForTimeout(300);
      for (const page of [tab, coming]) {
        await page.goto(`${server.origin}/campaigns`);
        await button(page, "Sign in with Example ID").waitFor();
      }
      assert.deepEqual(await sessions(), before);
    });
  });

  test("a tab that slept through a sign-out shows neither the question's person nor the trip's invite once it wakes", async () => {
    const dm = await signedUpAccount(server);
    const { link } = await newInvite(server, dm, (await newCampaign(server, dm, "Lanterns of Vel")).id);
    type Tab = { localStorage: { setItem(key: string, value: string): void }; document: { dispatchEvent(event: unknown): void }; dispatchEvent(event: unknown): void; Event: new (type: string) => unknown };
    for (const wakes of ["visibilitychange", "pageshow"]) {
      const who = person();
      await on(PHONE, link.slice(server.origin.length), undefined, async (page) => {
        await page.getByRole("link", { name: "Sign up to join" }).tap();
        await button(page, "Sign in with Example ID").tap();
        await atProvider(page);
        await said(page, `No account here is linked to ${who.label}.`);
        // What another tab's sign-out leaves in storage. A tab hears nothing of its own writes, as one asleep hears nothing of others'.
        await page.evaluate(() => (globalThis as unknown as Tab).localStorage.setItem("hoard.ended", "another tab's"));
        await said(page, `No account here is linked to ${who.label}.`);
        await page.getByLabel("Display name").focus();
        await page.evaluate((type) => {
          const tab = globalThis as unknown as Tab;
          (type === "pageshow" ? tab : tab.document).dispatchEvent(new tab.Event(type));
        }, wakes);
        await said(page, EXPIRED);
        assert.equal(await focused(page), EXPIRED, "the words take the focus of the field that went");
        assert.equal(await page.getByText(who.label).count(), 0);
        const still = page.getByText("You may still be signed in to Example ID.");
        const [words, again] = [await still.boundingBox(), await button(page, "Try again").boundingBox()];
        assert.ok(words!.y + words!.height <= again!.y, "the words come before the button that may bring the last person back");
        await layoutOk(page, PHONE, "ended-elsewhere");
        await page.getByRole("link", { name: "Back to Sign in" }).tap();
        await page.getByText("You may still be signed in to Example ID.").waitFor();
        // Within the same page load, as the app's own links go.
        await page.evaluate(() => {
          const tab = globalThis as unknown as Tab & { history: { pushState(state: null, title: string, url: string): void } };
          tab.history.pushState(null, "", "/join");
          tab.dispatchEvent(new tab.Event("popstate"));
        });
        await page.getByLabel("Invite code").waitFor();
        assert.equal(await page.getByText("Lanterns of Vel").count(), 0);
      });
    }
  });

  test("a sign-out in another tab takes the invite that a trip gave back from Sign up and from Join, and leaves one the tab opened itself", () => takesTheInvite(false));

  test("a sign-in in another tab takes no such invite when word of it comes before storage shows it, and the sign-out after it still does", () => takesTheInvite(true));

  /** With `late`, each tab hears of the device's first sign-in on the channel before its storage shows it, as a browser delivers them now and then. */
  async function takesTheInvite(late: boolean): Promise<void> {
    const [dm, account] = [await signedUpAccount(server), await signedUpAccount(server)];
    const { link } = await newInvite(server, dm, (await newCampaign(server, dm, "Lanterns of Vel")).id);
    const invite = link.slice(server.origin.length);
    await on(PHONE, "/signin", undefined, async (other, context) => {
      const pages: Page[] = [];
      for (const [way, came] of [["Sign up to join", true], ["Sign in to join", true], ["", false]] as const) {
        const page = await context.newPage();
        if (late) await page.addInitScript(storageComesLate);
        pages.push(page);
        await page.goto(server.origin + invite);
        if (!came) continue;
        await page.getByRole("link", { name: way }).tap();
        await button(page, "Sign in with Example ID").tap();
        await page.getByRole("heading", { name: "Test provider" }).waitFor();
        await page.goBack();
        await button(page, "Sign in with Example ID").waitFor();
        if (way === "Sign in to join") await page.goBack();
      }
      const [signUp, join, own] = pages as [Page, Page, Page];
      for (const page of pages) await page.getByText("Lanterns of Vel").first().waitFor();
      await other.getByLabel("Email").fill(account.email);
      await other.getByLabel("Password").fill(account.password);
      await button(other, "Sign in").tap();
      await button(other, /^Account: /).waitFor();
      if (late) for (const page of pages) await page.waitForFunction(() => (globalThis as { heardEarly?: boolean }).heardEarly === true);
      for (const page of pages) assert.notEqual(await page.getByText("Lanterns of Vel").count(), 0, "a sign-in takes nothing");
      await button(other, /^Account: /).tap();
      await button(other, "Sign out").tap();
      await other.waitForURL(`${server.origin}/signin`);
      await join.getByLabel("Invite code").waitFor();
      await said(signUp, "You need an invite to sign up here.");
      assert.deepEqual([await signUp.getByText("Lanterns of Vel").count(), await join.getByText("Lanterns of Vel").count()], [0, 0]);
      assert.notEqual(await own.getByText("Lanterns of Vel").count(), 0);
    });
  }

  test("an older tab's question answers nothing once another tab began a trip", async () => {
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const who = person();
    await on(PHONE, invite, undefined, async (older, context) => {
      await button(older, "Sign in with Example ID").tap();
      await atProvider(older);
      await button(older, "Make a new account").waitFor();
      const newer = await context.newPage();
      const second = person();
      await newer.goto(`${server.origin}/signin`);
      await button(newer, "Sign in with Example ID").tap();
      await atProvider(newer);
      await said(newer, `No account here is linked to ${second.label}.`);
      await button(older, "Make a new account").tap();
      await said(older, EXPIRED);
      await button(newer, "Cancel").tap();
      await newer.waitForURL(`${server.origin}/signin`);
      assert.equal((await db.query("select 1 from users where email = any($1)", [[who.email, second.email]])).rowCount, 0);
    });
  });

  test("an address with an account here, and one the provider did not verify, make none", async () => {
    const account = await signedUpAccount(server);
    const invite = (await makeInvite(server, 2)).slice(server.origin.length);
    person({ email: account.email });
    await on(PHONE, invite, undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await button(page, "Make a new account").tap();
      await said(page, `An account here already uses ${account.email}. Sign in with your password, then link Example ID in your account.`);
      await layoutOk(page, PHONE, "email-taken");
      await page.getByRole("link", { name: "Back to Sign in" }).tap();
      assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), account.email);
    });
    person({ email_verified: false });
    await on(PHONE, invite, undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, "Example ID didn't say that your email address is verified, so it can't be used for a new account. Whoever runs Example ID can change that.");
      assert.equal(await button(page, "Make a new account").count(), 0);
      await layoutOk(page, PHONE, "question-new-not-verified");
    });
  });

  test("Back after a sign-out shows the next person at this browser neither the last one's address nor their question", async () => {
    const taken = await signedUpAccount(server);
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const addresses = (page: Page) => page.getByText(/@/).count();
    const signedOut = async (page: Page) => {
      await button(page, /^Account: /).tap();
      await button(page, "Sign out").tap();
      await page.waitForURL(`${server.origin}/signin`);
    };
    // A failure that names an address, then a sign-in with the password and a sign-out, with no page load between them.
    await on(PHONE, invite, undefined, async (page) => {
      person({ email: taken.email });
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await button(page, "Make a new account").tap();
      await said(page, `An account here already uses ${taken.email}. Sign in with your password, then link Example ID in your account.`);
      await page.getByRole("link", { name: "Back to Sign in" }).tap();
      await page.getByLabel("Password").fill(taken.password);
      await button(page, "Sign in").tap();
      await button(page, /^Account: /).waitFor();
      await signedOut(page);
      for (let steps = 0; steps < 3; steps++) {
        await page.evaluate(() => (globalThis as unknown as { history: { back(): void } }).history.back());
        await page.waitForTimeout(150);
        assert.equal(await addresses(page), 0, `no address ${steps + 1} back, at ${new URL(page.url()).pathname}`);
      }
    });
    // A question another tab's sign-in overtook shows who is signed in, and the sign-out there ends it.
    const [account, who] = [await signedUpAccount(server), person()];
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from users");
    await on(PHONE, (await makeInvite(server)).slice(server.origin.length), undefined, async (page, context) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, `No account here is linked to ${who.label}.`);
      await useSession(context, server, account);
      await page.reload();
      await said(page, `You're signed in as ${account.displayName} (${account.email}). To make another account, sign out first.`);
      await layoutOk(page, PHONE, "question-signed-in");
      await button(page, "Sign out").tap();
      await page.waitForURL(`${server.origin}/signup`);
      // Without the invite, which was for whoever the question was about.
      await said(page, "You need an invite to sign up here.");
      assert.notEqual(await focused(page), undefined);
      await page.goto(`${server.origin}/sso`);
      await said(page, EXPIRED);
      assert.equal(await addresses(page), 0);
    });
    assert.deepEqual((await db.query("select count(*)::int as n from users")).rows, rows);
  });

  test("/sso opened with nothing to finish, or with somebody else's return, says so and never waits", async () => {
    for (const hash of ["", `#code=${randomUUID()}&state=${randomUUID()}`]) {
      await on(PHONE, `/sso${hash}`, undefined, async (page) => {
        await said(page, EXPIRED);
        assert.equal(page.url(), `${server.origin}/sso`);
        // A return pasted into the open page leaves the address too, and is nobody's trip.
        await page.evaluate(() => void ((globalThis as unknown as { location: { hash: string } }).location.hash = "code=pasted&state=pasted"));
        await page.waitForURL(`${server.origin}/sso`);
        await said(page, EXPIRED);
        await page.getByRole("link", { name: "Back to Sign in" }).tap();
        await page.waitForURL(`${server.origin}/signin`);
      });
    }
    await on(PHONE, "/sso", await signedUpAccount(server), async (page) => {
      await said(page, EXPIRED);
      assert.equal(await button(page, "Try again").count(), 0, "somebody signed in has nothing to sign in to");
      await page.getByRole("link", { name: "Back to Home" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
    });
  });

  test("a return the provider got wrong says so, and one the server never answered, or a limit refused, is sent again", async () => {
    await on(PHONE, "/signin", undefined, async (page, context, ip) => {
      person();
      provider.lies = { returned: { iss: "https://elsewhere.example.com" } };
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, "Signing in with Example ID didn't work. Try again, or use your password.");
      const who = person();
      await context.route("**/api/sso/finish", (route) => route.abort());
      await button(page, "Try again").tap();
      await atProvider(page);
      await said(page, "Can't reach the server. Check your connection and try again.");
      await context.unroute("**/api/sso/finish");
      // The browser's own address has made its 10 finishes in 10 seconds.
      const spent = `sso:finish:burst:ip:${ip}`;
      await db.query("insert into rate_events (key, at) select $1, now() + interval '1 hour' from generate_series(1, 10)", [spent]);
      await button(page, "Try again").tap();
      await page.getByText("Too many tries from your network. Try again in ").waitFor();
      await db.query("delete from rate_events where key = $1", [spent]);
      await button(page, "Try again").tap();
      await said(page, `No account here is linked to ${who.label}.`);
    });
  });

  test("an account with no password confirms each change at the provider, and sets a password", async () => {
    const who = person();
    const account = await withoutPassword(who);
    await on(PHONE, "/account", account, async (page) => {
      const [email, password] = [await opened(page, "Email"), await opened(page, "Password")];
      const confirm = async (at: Locator) => {
        await openLine(at);
        await button(at, "Confirm with Example ID").tap();
        await atProvider(page);
      };
      await said(email, "Confirm it's you by signing in to Example ID again.");
      assert.equal(await email.getByLabel("New email").count(), 0, "the form comes after it, since the trip would lose what was typed");
      await layoutOk(page, PHONE, "account-confirm");

      // Somebody else at the provider, then one who signed in too long ago.
      person();
      await confirm(password);
      await said(password, "That isn't the Example ID account linked here.");
      person(who);
      provider.ageRule = "ignored";
      provider.signedInAt -= 3_600;
      try {
        await confirm(password);
        await said(password, "Example ID didn't show a new sign-in. Try once more. If that fails too, ask whoever runs this server for a reset link.");
        await layoutOk(page, PHONE, "confirm-not-fresh");
      } finally {
        provider.ageRule = "once";
      }

      // A confirmation that ran out before it was used.
      person(who);
      await confirm(email);
      await said(email, "Confirmed. Make this change within 5 minutes.");
      await layoutOk(page, PHONE, "confirmed");
      await oneOfEachId(page, "Confirm it's you by signing in to Example ID again.");
      await db.query("delete from sso_proofs where user_id = $1", [await idOf(account.email)]);
      await email.getByLabel("New email").fill(newAddress("late"));
      await button(email, "Change email").tap();
      await said(email, "That confirmation ran out. Confirm again.");
      await waitFor("the focus on why", async () => (await focused(page)) === "That confirmation ran out. Confirm again." || null);

      // The same answer once the line was shut moves nobody away from the line they went on to.
      await confirm(email);
      await said(email, "Confirmed. Make this change within 5 minutes.");
      await db.query("delete from sso_proofs where user_id = $1", [await idOf(account.email)]);
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route("**/api/account/email", async (route) => {
        await held;
        await route.continue();
      });
      await email.getByLabel("New email").fill(newAddress("later"));
      await button(email, "Change email").tap();
      await button(email, "Cancel").tap();
      for (const name of ["Display name", "Single sign-on", "Signed-in devices"]) await opened(page, name);
      const top = () => page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY);
      await page.evaluate(() => (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 100_000));
      await waitFor("the page's end", async () => (await top()) > 100 || null);
      const before = await top();
      answer();
      await email.getByText("That confirmation ran out. Confirm again.", { exact: true }).waitFor({ state: "attached" });
      await page.waitForTimeout(300);
      assert.equal(await top(), before);

      // Nor somebody who went on to another line and left this one open.
      await confirm(email);
      await said(email, "Confirmed. Make this change within 5 minutes.");
      await db.query("delete from sso_proofs where user_id = $1", [await idOf(account.email)]);
      const kept = new Promise<void>((resolve) => (answer = resolve));
      await page.unroute("**/api/account/email");
      await page.route("**/api/account/email", async (route) => {
        await kept;
        await route.continue();
      });
      await email.getByLabel("New email").fill(newAddress("last"));
      await button(email, "Change email").tap();
      const name = (await opened(page, "Display name")).getByLabel("New name");
      await name.focus();
      answer();
      await said(email, "That confirmation ran out. Confirm again.");
      await page.waitForTimeout(300);
      assert.equal(await name.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement), true, "the focus stays in the name");
      await page.unroute("**/api/account/email");

      // Its only proof is spent with the change, so the form goes, and the words in its place take the focus.
      await confirm(email);
      await email.getByLabel("New email").fill(newAddress("moved"));
      await button(email, "Change email").tap();
      await waitFor("the form gone", async () => (await email.getByLabel("New email").count()) === 0 || null);
      await button(email, "Confirm with Example ID").waitFor();
      assert.match((await focused(page)) ?? "", /^(Email changed\.|Check )/);

      await confirm(password);
      await password.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await button(password, "Set password").tap();
      await said(password, "Password set. Every other device is signed out.");
      await said(password, `${who.label} on Example ID still opens this account. Unlink it under Single sign-on if you don't know it.`);
      assert.equal(await focused(page), "Password set. Every other device is signed out.");
      assert.equal(await password.getByRole("textbox").count(), 0, "the form asks for the new password once the line is opened again");
      await button(await opened(page, "Single sign-on"), "Unlink").waitFor();
      await openLine(email);
      await email.getByLabel("Current password").waitFor();
      assert.equal(await button(email, "Confirm with Example ID").count(), 0, "its password proves it from now on");
    });
  });

  test("a shut line's title keeps one line at 320 px, with its value under it where both don't fit, as another heading of the page", async () => {
    const who = person();
    const account = await withoutPassword(who);
    await on({ width: 320, height: 640, phone: true }, "/account", account, async (page) => {
      await holds(card(page, "Password"), "Not set");
      await holds(card(page, "Single sign-on"), who.label);
      await card(page, "Signed-in devices").getByRole("heading").getByText("1", { exact: true }).waitFor();
      for (const title of ["Email", "Display name", "Password", "Single sign-on", "Signed-in devices"]) {
        const words = page.getByRole("heading", { level: 2 }).getByText(title, { exact: true });
        const { height } = (await words.boundingBox())!;
        assert.ok(height < 30, `${title} is ${height} px high`);
      }
      await layoutOk(page, { width: 320, height: 640, phone: true }, "account-lines");
      // Beside a value a few px too wide for both, the title would be the one to break.
      for (let letters = 9; letters <= 17; letters++) {
        const label = "n".repeat(letters);
        await db.query("update sso_identities set label = $1 where user_id = $2", [label, await idOf(account.email)]);
        await page.reload();
        await holds(card(page, "Single sign-on"), label);
        const { height } = (await page.getByRole("heading", { level: 2 }).getByText("Single sign-on", { exact: true }).boundingBox())!;
        assert.ok(height < 30, `Single sign-on is ${height} px high beside ${letters} letters`);
      }
    });
  });

  test("a line shut before the server answers takes back its way to the provider, for Link and for Confirm with, and leaves another line's", async () => {
    const starts = async (page: Page) => {
      const held: Array<() => void> = [];
      await page.route("**/api/sso/start", async (route) => {
        await new Promise<void>((resolve) => held.push(resolve));
        await route.continue();
      });
      return { out: (n: number) => waitFor(`${n} starts out`, async () => held.length === n || null), answer: (n: number) => held[n]!() };
    };
    /** The answer comes, and the page and the name typed in another line are still there a moment later. */
    const stays = async (page: Page, answer: () => void) => {
      const answered = page.waitForResponse("**/api/sso/start");
      answer();
      await answered;
      await page.waitForTimeout(500);
      assert.equal(page.url(), `${server.origin}/account`);
      assert.equal(await card(page, "Display name").getByRole("textbox").inputValue(), "Bree of the Lamps");
    };

    const account = await signedUpAccount(server);
    const who = person();
    await on(PHONE, "/account", account, async (page) => {
      const sso = await opened(page, "Single sign-on");
      await (await opened(page, "Display name")).getByRole("textbox").fill("Bree of the Lamps");
      const { out, answer } = await starts(page);
      await sso.getByLabel("Current password").fill(account.password);
      await button(sso, "Link Example ID").tap();
      await out(1);
      await button(sso, "Cancel").tap();
      await stays(page, () => answer(0));
      // The line opens with its button free, and its next press goes.
      await openLine(sso);
      await sso.getByLabel("Current password").fill(account.password);
      await button(sso, "Link Example ID").tap();
      await out(2);
      answer(1);
      await atProvider(page);
      await said(page, `Link ${who.label} to this account?`);
    });

    await on(PHONE, "/account", await withoutPassword(person()), async (page) => {
      const email = await opened(page, "Email");
      await (await opened(page, "Display name")).getByRole("textbox").fill("Bree of the Lamps");
      const { out, answer } = await starts(page);
      await button(email, "Confirm with Example ID").tap();
      await out(1);
      await email.getByRole("heading").getByRole("button").tap();
      await stays(page, () => answer(0));
      await openLine(email);
      await button(email, "Confirm with Example ID").tap();
      await out(2);
      // Another line's press is the newest, so the first line shuts without it.
      const password = await opened(page, "Password");
      await button(password, "Confirm with Example ID").tap();
      await button(email, "Cancel").tap();
      // It goes out once the older one has ended, since each answer writes the browser's one cookie.
      answer(1);
      await out(3);
      answer(2);
      await atProvider(page);
      await said(password, "Confirmed. Make this change within 5 minutes.");
    });
  });

  test("an account with no password deletes itself after a fresh sign-in", async () => {
    const gone = await withoutPassword(person());
    await on(PHONE, "/account", gone, async (page) => {
      const deletion = card(page, "Delete account");
      await button(deletion, "Delete account").tap();
      await button(deletion, "Confirm with Example ID").tap();
      await atProvider(page, "cancel");
      await said(deletion, "Nothing was confirmed.");
      await button(deletion, "Confirm with Example ID").tap();
      await atProvider(page);
      await said(deletion, "Confirmed. Make this change within 5 minutes.");
      await layoutOk(page, PHONE, "delete-confirmed");
      // Loaded anew, the page has no trip's outcome to show, and Delete account goes with the press.
      await page.reload();
      await said(await opened(page, "Single sign-on"), "It's the only way into this account. Set a password to unlink it.");
      await button(deletion, "Delete account").tap();
      assert.equal(await focused(page), "Delete your account?");
      await said(deletion, "Confirmed. Make this change within 5 minutes.");
      await button(deletion, "Delete my account").tap();
      await page.waitForURL(`${server.origin}/signin`);
      assert.equal((await db.query("select 1 from users where email = $1", [gone.email])).rowCount, 0);
    });
  });

  test("an account with no password says so when it can't read how it signs in, and Delete account keeps the focus while it reads", async () => {
    const account = await withoutPassword(person());
    await on(PHONE, "/signin", undefined, async (page, context) => {
      let answer: (() => void) | null = null;
      await context.route("**/api/account/sso", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) }));
      await useSession(context, server, account);
      await page.goto(`${server.origin}/account`);
      const [sso, deletion] = [await opened(page, "Single sign-on"), card(page, "Delete account")];
      await button(sso, "Try again").waitFor();
      const [email, password] = [await opened(page, "Email"), await opened(page, "Password")];
      await button(deletion, "Delete account").tap();
      const unread = "Can't tell how you sign in right now. Try again under Single sign-on.";
      for (const at of [email, password, deletion]) await said(at, unread);
      assert.equal(await focused(page), "Delete your account?");
      assert.equal(await page.getByText("Checking how you sign in…").count(), 0);
      await layoutOk(page, PHONE, "account-unread");

      await context.unroute("**/api/account/sso");
      await context.route("**/api/account/sso", async (route) => {
        await new Promise<void>((resolve) => (answer = resolve));
        await route.continue();
      });
      await page.reload();
      await button(deletion, "Delete account").tap();
      await said(deletion, "Checking how you sign in…");
      answer!();
      await button(deletion, "Confirm with Example ID").waitFor();
      await said(deletion, "Confirm it's you by signing in to Example ID again.");
      assert.equal(await focused(page), "Delete your account?");
    });
  });

  test("a reset of a linked account says it unlinks the provider", async () => {
    const account = await signedUpAccount(server);
    await linked(account.email, person());
    await on(PHONE, await resetPath(account.email, settings()), undefined, async (page) => {
      await said(page, "This also unlinks Example ID. If you didn't link it, whoever did loses the account.");
      await layoutOk(page, PHONE, "reset-linked");
    });
  });
});

served("with accounts for anyone the provider knows", { OIDC_AUTO_CREATE: "true" }, () => {
  test("Sign up offers the provider without an invite, and a new person makes an account", async () => {
    const who = person();
    await on(DESK, "/signup", undefined, async (page) => {
      await button(page, "Sign in with Example ID").waitFor();
      assert.deepEqual([await page.getByRole("textbox").count(), await page.getByText("or with a password").count()], [0, 0], "a password still needs an invite");
      await layoutOk(page, DESK, "sign-up-anyone");
      await button(page, "Sign in with Example ID").click();
      await atProvider(page);
      await button(page, "Make a new account").waitFor();
      await layoutOk(page, DESK, "question-new-anyone");
      await button(page, "Make a new account").click();
      await page.waitForURL(`${server.origin}/campaigns`);
      assert.deepEqual(await linksOf(who.email!), [who.sub]);
    });
  });

  test("a failure on the way to a new account names no password, since that page has no form for one", async () => {
    await on(PHONE, "/signup", undefined, async (page) => {
      await page.route("**/api/sso/start", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "sso_unavailable" }) }), { times: 1 });
      await button(page, "Sign in with Example ID").tap();
      await said(page, "Example ID isn't answering. Try again soon.");
      person();
      provider.lies = { returned: { iss: "https://elsewhere.example.com" } };
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, "Signing in with Example ID didn't work. Try again.");
      await page.getByRole("link", { name: "Back to Sign up" }).waitFor();
    });
  });
});

describe("with sign-up open to anyone who gives an address", () => {
  const env = () => settings({ DEV_MAIL_DIR: mailDir });
  before(async () => {
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: env() });
    await admin(server, ["signup-mode", "open"], env());
  });
  beforeEach(clearLoopbackLimits);
  after(async () => {
    await admin(server, ["signup-mode", "invite"], env()).finally(() => server?.stop());
  });

  test("a new person the provider makes no account for is told to sign up with a password, not to ask for an invite", async () => {
    person();
    await on(PHONE, "/signin", undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, "To make a new one, sign up with your email address, then link Example ID in your account.");
      assert.equal(await page.getByText("an invite", { exact: false }).count(), 0);
      await layoutOk(page, PHONE, "question-new-open");
      await button(page, "Sign up").tap();
      await page.waitForURL(`${server.origin}/signup`);
      await page.getByLabel("Email").waitFor();
      await page.goto(`${server.origin}/sso`);
      await said(page, EXPIRED);
    });
  });

  test("a sign-out in another tab takes the address a sign-up mail went to from Sign up, with the invite that a trip gave back", async () => {
    const account = await emailedAccount(server, mailDir);
    const address = newAddress("bree");
    await on(PHONE, (await makeInvite(server)).slice(server.origin.length), undefined, async (page, context) => {
      await button(page, "Sign in with Example ID").tap();
      await page.getByRole("heading", { name: "Test provider" }).waitFor();
      await page.goBack();
      await page.getByLabel("Email").fill(address);
      await button(page, "Send sign-up link").tap();
      await said(page, `Check your email at ${address} for the next step.`);

      const other = await context.newPage();
      await other.goto(`${server.origin}/signin`);
      await other.getByLabel("Email").fill(account.email);
      await other.getByLabel("Password").fill(account.password);
      await button(other, "Sign in").tap();
      await button(other, /^Account: /).tap();
      assert.equal(await page.getByText(address).count(), 1, "a sign-in takes nothing");
      await button(other, "Sign out").tap();
      await other.waitForURL(`${server.origin}/signin`);
      await page.getByLabel("Email").waitFor();
      assert.deepEqual([await page.getByText(address).count(), await page.getByLabel("Email").inputValue()], [0, ""]);
    });
  });
});

served("without a provider", Object.fromEntries(["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_PROVIDER_NAME"].map((name) => [name, ""])), () => {
  test("/sso opened by hand names no provider", async () => {
    await on(PHONE, "/sso", undefined, async (page) => {
      await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
      assert.equal(await button(page, "Try again").count(), 0);
      await page.getByRole("link", { name: "Back to Sign in" }).waitFor();
    });
  });
});

describe("with passwords off", () => {
  const env = () => settings({ OIDC_PASSWORD_LOGIN: "false", DEV_MAIL_DIR: mailDir });
  let account: TestAccount;
  let stranger: TestAccount;
  beforeEach(clearLoopbackLimits);
  before(async () => {
    // Both accounts are from before passwords were turned off, with a session of their own.
    const earlier = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: settings() });
    try {
      account = await signedUpAccount(earlier, { displayName: "Corin" });
      stranger = await signedUpAccount(earlier, { displayName: "Dara" });
    } finally {
      await earlier.stop();
    }
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: env() });
  });
  after(() => server?.stop());

  test("Sign in and Sign up have the provider's button alone, and Forgot password and an old link say why", async () => {
    await on(PHONE, "/signin", undefined, async (page) => {
      await button(page, "Sign in with Example ID").waitFor();
      assert.deepEqual([await page.getByRole("textbox").count(), await page.getByRole("link").count()], [0, 0]);
      await layoutOk(page, PHONE, "sign-in-passwords-off");
    });
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const who = person();
    await on(PHONE, invite, undefined, async (page) => {
      await button(page, "Sign in with Example ID").tap();
      await atProvider(page);
      await said(page, "Already have an account here? Ask whoever runs this server for a reset link.");
      assert.equal(await button(page, "I already have an account").count(), 0);
      await layoutOk(page, PHONE, "question-new-passwords-off");
      await button(page, "Make a new account").tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.goto(`${server.origin}/account`);
      await said(await opened(page, "Single sign-on"), `Linked to ${who.label} on Example ID.`);
      await said(card(page, "Single sign-on"), "To link another, ask whoever runs this server for a reset link.");
    });
    const gone = "A".repeat(43);
    await on(PHONE, "/forgot", undefined, async (page) => {
      await said(page, "Signing in with a password is turned off on this server. If you can't sign in, ask whoever runs this server for a reset link.");
      await page.getByRole("link", { name: "Back to Sign in" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
    });
    await on(PHONE, `/welcome#token=${gone}`, undefined, (page) => said(page, "Signing in with a password is turned off on this server."));
    await on(PHONE, `/reset#token=${gone}`, undefined, (page) => said(page, "This link no longer works. Each link works once, until it expires. Ask whoever runs this server for a reset link."));
  });

  test("the button works again after its person stopped the way to a provider that never answers", async () => {
    const who = person();
    await linked(account.email, who);
    await on(PHONE, "/signin?next=%2Faccount", undefined, async (page) => {
      const provided = button(page, "Sign in with Example ID");
      await provided.waitFor();
      let asked = 0;
      await page.route(`${provider.issuer}/**`, () => void asked++);
      // Playwright waits for a load that is under way before it touches the page, so the page stops it itself, half a second into it.
      await page.evaluate(() => {
        const page = globalThis as unknown as { document: { querySelector(of: string): unknown }; setTimeout(run: () => void, ms: number): void; stop(): void };
        const watch = () => (page.document.querySelector('button[aria-busy="true"]') ? page.setTimeout(() => page.stop(), 500) : page.setTimeout(watch, 20));
        watch();
      });
      await provided.tap({ noWaitAfter: true });
      await page.waitForTimeout(900);
      assert.deepEqual([page.url(), asked], [`${server.origin}/signin?next=%2Faccount`, 1], "the load had begun, and was stopped");
      await page.unroute(`${provider.issuer}/**`);
      await provided.tap();
      await atProvider(page);
      await page.waitForURL(`${server.origin}/account`);
      await said(await opened(page, "Single sign-on"), `Linked to ${who.label} on Example ID.`);
    });
  });

  test("the owner's reset link asks another account's browser to sign out first, then signs in to a line that links the provider", async () => {
    const reset = await resetPath(account.email, env());
    const who = person();
    await on(PHONE, reset, stranger, async (page) => {
      const submitted: string[] = [];
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === "/api/password/reset") submitted.push(req.method());
      });
      await said(page, `You're signed in as Dara (${stranger.email}). To reset the password of ${account.email}, sign out first.`);
      assert.equal(await page.getByLabel("New password", { exact: true }).count(), 0);
      await layoutOk(page, PHONE, "reset-signed-in-as-another");
      await button(page, "Sign out").tap();
      await page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      assert.deepEqual(submitted, [], "nothing is sent while the other account is signed in");
      await button(page, "Save password").tap();
      await page.waitForURL(`${server.origin}/account`);
      assert.deepEqual(submitted, ["POST"]);
      const sso = card(page, "Single sign-on");
      await said(sso, "You're signed in. Link Example ID now, since this browser is the only way into your account until you do.");
      await layoutOk(page, PHONE, "line-after-reset");
      await sso.getByLabel("Current password").fill(NEW_PASSWORD);
      await button(sso, "Link Example ID").tap();
      await atProvider(page);
      await button(page, "Link").tap();
      await said(sso, `Linked to ${who.label} on Example ID.`);
      // Either proves who is here now, so the password stays beside the provider.
      const email = await opened(page, "Email");
      await button(email, "Confirm with Example ID").waitFor();
      await said(email, "or with your current password");
      await email.getByLabel("Current password").waitFor();
      await layoutOk(page, PHONE, "account-either");
      await oneOfEachId(page, "Confirm it's you by signing in to Example ID again.");
    });
  });

  test("a page from before the change says that passwords are off", async () => {
    await on(PHONE, "/signin", undefined, async (page, context) => {
      await context.route("**/api/config", async (route) => {
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...((await res.json()) as object), passwordLogin: true } });
      });
      await page.reload();
      await page.getByLabel("Email", { exact: true }).fill(newAddress());
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await button(page, "Sign in").tap();
      await said(page, "Signing in with a password is turned off on this server.");
    });
  });
});

served("with a long provider's name", { OIDC_PROVIDER_NAME: LONG_NAME, OIDC_AUTO_CREATE: "true" }, () => {
  for (const size of WIDTHS) {
    test(`every screen fits at ${size.width} px, with a long label, name and address`, async () => {
      const long = { preferred_username: "bree-of-the-very-long-lantern-name".repeat(6), name: "Bree Tealeaf-Lanternhouse of the Northern Fens and Marshes" };
      const email = newAddress("a".repeat(55));
      person({ ...long, email });
      await on(size, "/signin", undefined, async (page) => {
        await layoutOk(page, size, "long-sign-in");
        await button(page, `Sign in with ${LONG_NAME}`).click();
        await atProvider(page);
        await button(page, `Use another ${LONG_NAME} account`).waitFor();
        await layoutOk(page, size, "long-question-new");
        await button(page, `Use another ${LONG_NAME} account`).click();
        await atProvider(page);
        await page.getByText(/^Still /).waitFor();
        await layoutOk(page, size, "long-question-still");
      });
      await on(size, "/sso", undefined, (page) => layoutOk(page, size, "long-expired"));

      const dm = await signedUpAccount(server);
      const campaign = await newCampaign(server, dm, longCampaignName());
      const at = new URL((await newInvite(server, dm, campaign.id)).link);
      await on(size, at.pathname + at.hash, undefined, async (page) => {
        await page.getByRole("link", { name: "Sign up to join" }).click();
        await button(page, `Sign in with ${LONG_NAME}`).waitFor();
        await layoutOk(page, size, "long-sign-up-to-join");
        await button(page, `Sign in with ${LONG_NAME}`).click();
        await atProvider(page);
        await button(page, "Make a new account").waitFor();
        await layoutOk(page, size, "long-question-join");
      });

      const account = await signedUpAccount(server, { email: newAddress("b".repeat(55)) });
      const who = person({ ...long, email });
      await on(size, "/account", account, async (page) => {
        const sso = await opened(page, "Single sign-on");
        await sso.getByLabel("Current password").fill(account.password);
        await button(sso, `Link ${LONG_NAME}`).click();
        await atProvider(page);
        await button(page, "Link").waitFor();
        await layoutOk(page, size, "long-question-link");
        await button(page, "Link").click();
        await said(sso, `Linked. You can now sign in with ${LONG_NAME}.`);
        await layoutOk(page, size, "long-account-linked");
        await db.query("update users set password_hash = null where email = $1", [account.email]);
        await page.reload();
        await button(await opened(page, "Email"), `Confirm with ${LONG_NAME}`).waitFor();
        await layoutOk(page, size, "long-account-confirm");
      });
      assert.deepEqual(await linksOf(account.email), [who.sub]);
    });
  }
});

served("with a provider's name that has no spaces", { OIDC_PROVIDER_NAME: UNBROKEN_NAME }, () => {
  test("every title and button breaks it at 320 px", async () => {
    const [size] = WIDTHS;
    person();
    await on(size, "/signin", undefined, async (page) => {
      await layoutOk(page, size, "unbroken-sign-in");
      await button(page, `Sign in with ${UNBROKEN_NAME}`).tap();
      await atProvider(page);
      await button(page, `Use another ${UNBROKEN_NAME} account`).waitFor();
      await layoutOk(page, size, "unbroken-question-new");
    });
    await on(size, "/sso", undefined, (page) => layoutOk(page, size, "unbroken-expired"));
    await on(size, "/account", await withoutPassword(person()), async (page) => {
      await button(await opened(page, "Email"), `Confirm with ${UNBROKEN_NAME}`).waitFor();
      await layoutOk(page, size, "unbroken-account");
    });
  });
});

test("no page logged an error of its own", () => {
  const own = consoles.flatMap((watch) => [...watch.errors, ...watch.warnings]).filter((line) => !/Failed to load resource: (the server responded with a status of \d+|net::ERR_FAILED)/.test(line));
  assert.deepEqual(own, []);
});
