import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { admin, clearLoopbackLimits, makeInvite, newAddress, PASSWORD, signedUpAccount, signInCookie, stillSignedIn, useSession, visitorIp, type TestAccount } from "./accounts.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * Sign-up from an invite, sign-in and sign-out in the browser
 * (docs/design/m1-accounts.md, sections 7 and 11, Flows end to end and
 * Narrow screens): the owner's invite from the admin command, the
 * suggested password, the link's fragment gone before the first render,
 * keyboard-only sign-in, and every state of Sign in and Sign up at 320,
 * 360, 390 and 768 px with nothing overflowing sideways and 44 px targets
 * on phones.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
/** An account in its own right, for the taken address and the signed-in notice. The long local part is the longest an address may have. */
let existing: TestAccount;
const consoles: ConsoleWatch[] = [];

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { TRUST_CF_CONNECTING_IP: "1" } });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  // The visitors' addresses come round again in each run, so their hours start empty too.
  await db.query("delete from rate_events where key like '%:198.19.%'");
  existing = await signedUpAccount(server, { email: newAddress("a".repeat(55)), displayName: "Corin Ashgrove of the Long Name Guild" });
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

/**
 * A page in a fresh context. Its init script records the address each time
 * the app draws into the page, so a test can tell what the address bar held
 * at the first render. Each has a client address of its own, `ip`, so the
 * pages of all tests never share the 120 requests a minute that one has.
 */
async function open(size: Size, path: string, opts: { account?: TestAccount } = {}): Promise<{ context: BrowserContext; page: Page; ip: string }> {
  const ip = visitorIp();
  const context = await browser.newContext({ extraHTTPHeaders: { "cf-connecting-ip": ip }, viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  if (opts.account) await useSession(context, server, opts.account);
  const page = await context.newPage();
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      __renders: string[];
      location: { href: string };
      document: { getElementById(id: string): { querySelector(s: string): unknown } | null };
      MutationObserver: new (cb: () => void) => { observe(target: unknown, opts: unknown): void };
    };
    g.__renders = [];
    new g.MutationObserver(() => {
      if (g.document.getElementById("root")?.querySelector("section, header")) g.__renders.push(g.location.href);
    }).observe(g.document, { childList: true, subtree: true });
  });
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await page.goto(server.origin + path);
  await page.locator("section, header").first().waitFor();
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  return { context, page, ip };
}

/** The address bar at the app's first render. */
function firstRender(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { __renders: string[] }).__renders[0]);
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  if (size.width === 320 || size.width === 390) await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

async function focusedId(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id);
}

async function fill(page: Page, fields: Record<string, string>): Promise<void> {
  for (const [label, value] of Object.entries(fields)) await page.getByLabel(label, { exact: true }).fill(value);
}

/** Waits for `words`, and names what the page shows in their place where they never come. */
async function says(page: Page, words: string): Promise<void> {
  await page.getByText(words).waitFor().catch(async (cause: unknown) => {
    throw new Error(`"${words}" never came. The page shows: ${await page.locator("body").innerText()}`, { cause });
  });
}

describe("the owner's invite to a signed-in account", () => {
  test("sign up from the invite with a suggested password, sign out, a wrong password, then sign in", async () => {
    const link = await makeInvite(server);
    const path = link.slice(server.origin.length);
    const { context, page } = await open(PHONE, path);
    try {
      assert.equal(new URL((await firstRender(page)) ?? "").hash, "", "the invite left the address bar before the first render");
      assert.equal(new URL(page.url()).hash, "");
      await page.getByRole("heading", { name: "Sign up" }).waitFor();
      const email = newAddress("bree");
      await fill(page, { Email: email, "Display name": "Bree" });
      await page.getByText("Five words that are easy to read and type.").waitFor();
      const main = page.getByRole("button", { name: "Create account" });
      const stood = await main.boundingBox();
      await page.getByRole("button", { name: "Use a suggested password" }).tap();
      const suggested = await page.getByLabel("Password", { exact: true }).inputValue();
      assert.match(suggested, /^[a-z]+(-[a-z]+){4}$/, "five words");
      // In a live region, so a screen reader reads the words out while focus stays on the button.
      await page.getByRole("status").filter({ hasText: `Your password: ${suggested}` }).waitFor();
      assert.deepEqual(await main.boundingBox(), stood, "the main button never moves");
      await layoutOk(page, PHONE, "flow-sign-up-suggested");
      await page.getByRole("button", { name: "Create account" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();

      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByText(email, { exact: true }).waitFor();
      await layoutOk(page, PHONE, "flow-account-menu");
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByRole("heading", { name: "Sign in" }).waitFor();

      await fill(page, { Email: email, Password: "not-the-password-at-all" });
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.getByText("That email and password don't match. Check both and try again.").first().waitFor();
      assert.equal(await focusedId(page), "password", "focus moves to the field with the error");
      await page.getByLabel("Password", { exact: true }).fill(suggested);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("the same invite opened again while its sign-up is on its way gets a fresh check and form", async () => {
    const path = (await makeInvite(server)).slice(server.origin.length);
    const { context, page } = await open(PHONE, path);
    try {
      const email = newAddress("again");
      await fill(page, { Email: email, "Display name": "Bree", Password: PASSWORD });
      let release = () => {};
      let arrived = () => {};
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      await page.route("**/api/sign-up/invite", async (route) => {
        arrived();
        await new Promise<void>((resolve) => (release = resolve));
        await route.continue();
      });
      await page.getByRole("button", { name: "Create account" }).tap();
      await reached;
      const checked = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/sign-up-invites/check");
      await page.evaluate((h) => ((globalThis as unknown as { location: { hash: string } }).location.hash = h), path.slice("/signup".length));
      await checked;
      await page.waitForFunction(() => (globalThis as unknown as { document: { getElementById(s: string): { value: string } | null } }).document.getElementById("email")?.value === "", undefined, { timeout: 5000 });
      const answered = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/sign-up/invite");
      release();
      await answered;
      // The first opening's answer signed this device in, so the page says so.
      await page.getByText(`You're signed in as Bree (${email}).`, { exact: false }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("the owner's reset-link opens Reset password, which ends on Sign in with the address filled in", async () => {
    const account = await signedUpAccount(server, { email: newAddress("forgetful") });
    const link = (await admin(server, ["reset-link", account.email])).split("\n").find((line) => line.includes("/reset#token="))!.trim();
    const { context, page } = await open(PHONE, link.slice(server.origin.length));
    try {
      assert.equal(new URL((await firstRender(page)) ?? "").hash, "", "the token left the address bar before the first render");
      await page.getByRole("heading", { name: "Reset password" }).waitFor();
      await page.getByLabel("New password", { exact: true }).fill("harbor-kettle-otter-lantern-maple");
      await page.getByRole("button", { name: "Save password" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByText("Password saved. Every device is signed out. Sign in with your new password.").waitFor();
      assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), account.email);
    } finally {
      await context.close();
    }
  });

  test("a device signed in to another account that resets a password says so in place, and leaves Sign in nothing until it signs out", async () => {
    const forgetful = await signedUpAccount(server, { email: newAddress("forgetful"), displayName: "Bree" });
    const here = await signedUpAccount(server, { email: newAddress("here"), displayName: "Corin" });
    const resetLink = async () => (await admin(server, ["reset-link", forgetful.email])).split("\n").find((line) => line.includes("/reset#token="))!.trim().slice(server.origin.length);
    const saved = `Password saved. Every device signed in as ${forgetful.email} is signed out. This device is still signed in as Corin (${here.email}). To sign in as ${forgetful.email}, sign out first.`;
    const { context, page } = await open(PHONE, await resetLink(), { account: here });
    try {
      await page.getByRole("heading", { name: "Reset password" }).waitFor();
      await page.getByText(forgetful.email, { exact: true }).waitFor();
      await page.getByLabel("New password", { exact: true }).fill("harbor-kettle-otter-lantern-maple");
      await page.getByRole("button", { name: "Save password" }).tap();
      await page.getByText(saved).waitFor();
      assert.equal(new URL(page.url()).pathname, "/reset", "no Sign in page, which would send this device Home");
      assert.equal(await stillSignedIn(server, here.cookie), true);
      await layoutOk(page, PHONE, "reset-saved-elsewhere");

      // Home, then a sign-out from the menu: Sign in shows no trace of the reset.
      await page.getByRole("link", { name: "Back to Home" }).tap();
      await page.getByRole("button", { name: "Account: Corin" }).tap();
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), "");
      assert.equal(await page.getByText("Password saved.", { exact: false }).count(), 0);

      // Signed in again, the page's own Sign out goes on to Sign in with the address filled in.
      const again = await signInCookie(server, here);
      await context.addCookies([{ name: "hoard", value: again, url: server.origin, httpOnly: true, sameSite: "Strict" }]);
      await page.goto(server.origin + (await resetLink()));
      await page.getByLabel("New password", { exact: true }).fill("kettle-otter-lantern-maple-harbor");
      await page.getByRole("button", { name: "Save password" }).tap();
      await page.getByText(saved).waitFor();
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByText("Password saved. Every device is signed out. Sign in with your new password.").waitFor();
      assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), forgetful.email);
    } finally {
      await context.close();
    }
  });

  test("a signed-out device that opens an app path signs in, then returns to it", async () => {
    const { context, page } = await open(PHONE, "/campaigns/new");
    try {
      await page.waitForURL(`${server.origin}/signin?next=%2Fcampaigns%2Fnew`);
      await fill(page, { Email: existing.email, Password: PASSWORD });
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL(`${server.origin}/campaigns/new`);
      await page.getByRole("heading", { level: 1, name: "New campaign" }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a return path to another site goes Home instead", async () => {
    const { context, page } = await open(PHONE, "/signin?next=%2F%2Fevil.example%2F");
    try {
      await fill(page, { Email: existing.email, Password: PASSWORD });
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
    } finally {
      await context.close();
    }
  });

  test("an invite link whose path starts with // still opens the app, on this origin", async () => {
    const { context, page } = await open(PHONE, `//evil.example/x#invite=${"A".repeat(43)}`);
    try {
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      const url = new URL(page.url());
      assert.equal(url.origin, server.origin);
      assert.equal(url.hash, "");
      assert.equal(new URL((await firstRender(page)) ?? "").hash, "", "the invite left the address bar before the first render");
    } finally {
      await context.close();
    }
  });

  test("sign in with the keyboard alone", async () => {
    const { context, page } = await open(WIDTHS[3], "/signin");
    try {
      await page.keyboard.press("Tab");
      assert.equal(await focusedId(page), "email");
      await page.keyboard.type(existing.email);
      await page.keyboard.press("Tab");
      assert.equal(await focusedId(page), "password");
      await page.keyboard.type(PASSWORD);
      await page.keyboard.press("Enter");
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("an invite whose check failed puts the focus in the form's first field once it is read again, at a press on Try again and by itself while that has the focus, and else leaves it alone", async () => {
    const context = await browser.newContext({ viewport: { width: PHONE.width, height: PHONE.height } });
    try {
      for (const { pressed, onIt } of [
        { pressed: true, onIt: true },
        { pressed: false, onIt: true },
        { pressed: false, onIt: false },
      ]) {
        const page = await context.newPage();
        // Every API read is answered here, as in the test of a limit and a failure below, so these loads need no address of their own either.
        await page.route("**/api/config", (route) => route.fulfill({ json: { signup: "invite", email: false, turnstileSiteKey: null, passwordLogin: true, sso: null } }));
        await page.route("**/api/account", (route) => route.fulfill({ status: 401, json: { error: "no_session" } }));
        let away = true;
        await page.route("**/api/sign-up-invites/check", (route) => (away ? route.abort() : route.fulfill({ status: 204 })));
        await page.goto(`${server.origin}/signup#invite=${"A".repeat(43)}`);
        const again = page.getByRole("button", { name: "Try again", exact: true });
        await again.waitFor();
        if (onIt) await again.focus();
        away = false;
        if (pressed) await again.press("Enter");
        else await page.evaluate(() => (globalThis as unknown as { dispatchEvent(e: Event): void }).dispatchEvent(new Event("online")));
        await page.getByLabel("Email", { exact: true }).waitFor();
        await again.waitFor({ state: "detached" });
        assert.equal(await focusedId(page), onIt ? "email" : "", `pressed: ${pressed}, on it: ${onIt}`);
        await page.close();
      }
    } finally {
      await context.close();
    }
  });
});

for (const size of WIDTHS) {
  describe(`Sign in and Sign up at ${size.width} px`, () => {
    test("Sign in: empty, wrong, slowed and offline", async () => {
      const { context, page, ip } = await open(size, "/signin");
      try {
        await layoutOk(page, size, "sign-in");
        await fill(page, { Email: existing.email, Password: "not-the-password-at-all" });
        await page.getByRole("button", { name: "Sign in" }).click();
        await page.getByText("That email and password don't match. Check both and try again.").first().waitFor();
        await layoutOk(page, size, "sign-in-wrong");

        // 28 failures or more in the last 15 minutes: each retry waits minutes.
        await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 28)", [`signin:ip:${ip}`]);
        try {
          await page.getByRole("button", { name: "Sign in" }).click();
          await page.getByText(/^Too many tries from your network\. Try again in \d+ minutes\.$/).waitFor();
          await layoutOk(page, size, "sign-in-slowed");
        } finally {
          await db.query("delete from rate_events where key = $1", [`signin:ip:${ip}`]);
        }

        await context.setOffline(true);
        await page.getByRole("button", { name: "Sign in" }).click();
        await page.getByText("Can't reach the server. Check your connection and try again.").waitFor();
        await layoutOk(page, size, "sign-in-offline");
        await context.setOffline(false);
      } finally {
        await context.close();
      }
    });

    test("Sign up: the form, a suggestion, a taken address and a refused password", async () => {
      const path = (await makeInvite(server)).slice(server.origin.length);
      const { context, page } = await open(size, path);
      try {
        await page.getByRole("button", { name: "Create account" }).waitFor();
        await layoutOk(page, size, "sign-up");
        await fill(page, { Email: existing.email, "Display name": "Corin Ashgrove of the Long Name Guild" });
        await page.getByRole("button", { name: "Use a suggested password" }).click();
        await page.getByRole("button", { name: "Create account" }).click();
        await page.getByText("That email already has an account.").first().waitFor();
        assert.equal(await focusedId(page), "email");
        await page.getByRole("link", { name: "Sign in" }).waitFor();
        await layoutOk(page, size, "sign-up-taken");

        await fill(page, { Email: newAddress("a".repeat(55)), Password: "short" });
        await page.getByRole("button", { name: "Create account" }).click();
        await page.getByText("Use at least 15 characters.").first().waitFor();
        assert.equal(await focusedId(page), "password");
        await layoutOk(page, size, "sign-up-short");
      } finally {
        await context.close();
      }
    });

    test("Sign up: no invite, a closed server, an invite that no longer works, and a device already signed in", async () => {
      const none = await open(size, "/signup");
      try {
        await none.page.getByText("You need an invite to sign up here.").waitFor();
        await layoutOk(none.page, size, "sign-up-no-invite");
      } finally {
        await none.context.close();
      }

      await admin(server, ["signup-mode", "closed"]);
      try {
        const closed = await open(size, "/signup");
        try {
          await closed.page.getByText("This server isn't taking new accounts.").waitFor();
          await layoutOk(closed.page, size, "sign-up-closed");
        } finally {
          await closed.context.close();
        }
      } finally {
        await admin(server, ["signup-mode", "invite"]);
      }

      const gone = await open(size, `/signup#invite=${"A".repeat(43)}`);
      try {
        await says(gone.page, "This invite no longer works. Ask the person who sent it for a new one.");
        assert.equal(new URL((await firstRender(gone.page)) ?? "").hash, "");
        await layoutOk(gone.page, size, "sign-up-invite-gone");
      } finally {
        await gone.context.close();
      }

      const signedIn = await open(size, "/signup", { account: existing });
      try {
        await signedIn.page.getByText(/^You're signed in as Corin Ashgrove of the Long Name Guild \(a{55}-/).waitFor();
        await layoutOk(signedIn.page, size, "sign-up-signed-in");
      } finally {
        await signedIn.context.close();
      }
    });

    test("Forgot password on a server without email says to ask the person who runs it", async () => {
      const { context, page } = await open(size, "/signin");
      try {
        await page.getByRole("link", { name: "Forgot password?" }).click();
        await page.waitForURL(`${server.origin}/forgot`);
        await page.getByText("This server can't send email. Ask the person who runs it to reset your password.").waitFor();
        await layoutOk(page, size, "forgot-no-email");
      } finally {
        await context.close();
      }
    });

    test("Sign up: slowed and busy, and a server that answers with a limit or a failure rather than not at all", async () => {
      const path = (await makeInvite(server)).slice(server.origin.length);
      const { context, page, ip } = await open(size, path);
      try {
        await page.getByRole("button", { name: "Create account" }).waitFor();
        await fill(page, { Email: newAddress("slowed"), "Display name": "Bree", Password: PASSWORD });
        // 28 failures or more in the last 15 minutes: each retry waits minutes.
        await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 28)", [`signin:ip:${ip}`]);
        try {
          await page.getByRole("button", { name: "Create account" }).click();
          await page.getByText(/^Too many tries from your network\. Try again in \d+ minutes\.$/).waitFor();
          await layoutOk(page, size, "sign-up-slowed");
        } finally {
          await db.query("delete from rate_events where key = $1", [`signin:ip:${ip}`]);
        }

        // A full hashing queue cannot be made on demand, so its answer is.
        await page.route("**/api/sign-up/invite", (route) => route.fulfill({ status: 429, headers: { "retry-after": "2" }, json: { error: "busy" } }));
        await page.getByRole("button", { name: "Create account" }).click();
        await page.getByText("The server is busy. Try again in a moment.").waitFor();
        await layoutOk(page, size, "sign-up-busy");
      } finally {
        await context.close();
      }

      // The invite check and the boot, each answered with a limit and then a failure: neither reads as an unreachable server.
      for (const [url, name] of [
        ["**/api/sign-up-invites/check", "invite-check"],
        ["**/api/config", "boot"],
      ] as const) {
        for (const [answer, words] of [
          [{ status: 429, headers: { "retry-after": "240" }, json: { error: "rate_limited" } }, "Too many tries from your network. Try again in 4 minutes."],
          [{ status: 500, json: { error: "internal" } }, "Something went wrong. Try again in a moment."],
        ] as const) {
          const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
          try {
            const page = await context.newPage();
            // Every API read is answered here, so these loads need no address of their own for the 120 requests a minute that one may make.
            await page.route("**/api/config", (route) => route.fulfill({ json: { signup: "invite", email: false, turnstileSiteKey: null } }));
            await page.route("**/api/account", (route) => route.fulfill({ status: 401, json: { error: "no_session" } }));
            await page.route(url, (route) => route.fulfill(answer));
            await page.goto(`${server.origin}/signup#invite=${"A".repeat(43)}`);
            await page.getByText(words).waitFor();
            assert.equal(await page.getByText("Can't reach the server. Check your connection and try again.").count(), 0);
            await page.getByRole("button", { name: "Try again" }).waitFor();
            await layoutOk(page, size, `sign-up-${name}-${answer.status}`);
          } finally {
            await context.close();
          }
        }
      }
    });

    test("the header's menu with a long name and the longest local part an address may have", async () => {
      const { context, page } = await open(size, "/", { account: existing });
      try {
        await page.getByRole("button", { name: `Account: ${existing.displayName}` }).click();
        await page.getByText(existing.email, { exact: true }).waitFor();
        await layoutOk(page, size, "account-menu-long");
        await page.keyboard.press("Escape");
        await page.getByText(existing.email, { exact: true }).waitFor({ state: "detached" });
      } finally {
        await context.close();
      }
    });
  });
}

describe("the pages' console", () => {
  test("no page logged an error or a warning, a Trusted Types or CSP refusal included", () => {
    // Chrome logs every answer of 400 or more as a failed resource, such as
    // the 401 of a signed-out device's account read, which these pages expect.
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
