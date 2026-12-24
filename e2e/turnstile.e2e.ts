import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import { addressHmac, addressKey } from "../server/auth/addressKey.ts";
import { DEVELOPMENT_SECRET_KEY } from "../server/config.ts";
import { admin, clearLoopbackLimits, devMails, emailedAccount, makeInvite, newAddress, visitorIp } from "./accounts.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, ROOT, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";
import { startServices, type Services } from "./services.ts";

/**
 * Turnstile in the page (docs/design/m1-accounts.md, sections 6, 7 and 11,
 * Turnstile in the page and Narrow screens). Cloudflare's script is routed
 * to a stub that keeps the real widget's sizes (150 by 140 px compact, at
 * least 300 by 65 px flexible) and draws an iframe from Cloudflare's host,
 * as the real one does. It runs under the app's CSP and Trusted Types,
 * renders `compact` at 320 px, and gives its token to Sign in and Sign up.
 * A stub that sets `innerHTML`, as a script that knows nothing of Trusted
 * Types would, forces the fallback: the widget page in its iframe, under
 * its own policy, whose token the form takes, while a message from another
 * origin or another window changes nothing. Without a key nothing loads.
 *
 * The server's siteverify call goes to a stub of Cloudflare on this
 * machine (e2e/services.ts), which passes a token that starts with
 * `solved`, refuses one with `refused`, and answers 502 to one with
 * `down`.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];
const PASSWORD = "otter-lantern-maple-harbor-kettle";
// Cloudflare's published test keys, which hold nothing secret.
const SITE_KEY = "1x00000000000000000000AA";
const KEYS = { TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET: "test-secret" };

const WORK = path.join(ROOT, "test-results", "e2e-turnstile", randomUUID());
const MAIL_DIR = path.join(WORK, "mail");
const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
const key = addressKey(DEVELOPMENT_SECRET_KEY);
let server: Server;
let browser: Browser;
let db: pg.Pool;
let services: Services;
const consoles: ConsoleWatch[] = [];

async function startHoard(env: Record<string, string>): Promise<Server> {
  return startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { DEV_MAIL_DIR: MAIL_DIR, TRUST_CF_CONNECTING_IP: "1", ...services.serverEnv, ...env } });
}

before(async () => {
  services = await startServices(WORK);
  server = await startHoard(KEYS);
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
  await admin(server, ["signup-mode", "open"], { DEV_MAIL_DIR: MAIL_DIR });
});

beforeEach(async () => {
  await db.query("delete from rate_events where key like '%:198.19.%' or key in ('signup:site', 'mail:open', 'mail:members', 'mail:invited')");
});

after(async () => {
  await browser?.close();
  if (server) await admin(server, ["signup-mode", "invite"]).catch(() => undefined);
  await db?.end();
  await server?.stop();
  await services?.close();
  rmSync(WORK, { recursive: true, force: true });
});

type Stub = {
  /**
   * `works` keeps to Trusted Types. The rest fail on the app's pages, each
   * its own way: `breaks` sets innerHTML as it renders and throws,
   * `swallows` does too but catches the throw and draws anyway, `throws`
   * throws an error of its own as it renders, `unstarted` loads without
   * defining `window.turnstile`, `missing` fails to load, `hangs` is a
   * request that never answers, and `stalls` throws on the app's pages
   * while the widget page itself never answers. A test may change the
   * kind, and the next request for the script gets the new one.
   */
  kind: "works" | "breaks" | "swallows" | "throws" | "unstarted" | "missing" | "hangs" | "stalls";
  /** What the stub's tokens start with, which decides the server stub's answer. */
  token: "solved" | "refused" | "down";
  /** Solve only when the test calls `__stubSolve()`, rather than at once. */
  manual: boolean;
};

/** The stand-in for Cloudflare's api.js. It keeps the real widget's sizes and draws an iframe from Cloudflare's host. */
function stubScript(stub: Stub): string {
  return `(() => {
  const widgets = new Map();
  let n = 0;
  // The widget page has no Trusted Types, so each failing kind works there.
  const framed = location.pathname === "/turnstile.html";
  if (${stub.kind === "unstarted"} && !framed) return;
  window.turnstile = {
    render(container, options) {
      if (${stub.kind === "breaks"}) {
        const probe = document.createElement("div");
        probe.innerHTML = "<b>a script that knows nothing of Trusted Types</b>";
      }
      if (${stub.kind === "swallows"}) {
        try {
          document.createElement("div").innerHTML = "<b>caught</b>";
        } catch {}
      }
      if (${stub.kind === "throws" || stub.kind === "stalls"} && !framed) throw new Error("the stub broke");
      const id = "stub-" + ++n;
      const compact = options.size === "compact";
      const box = document.createElement("div");
      box.setAttribute("data-stub-turnstile", String(options.size));
      box.setAttribute("data-stub-sitekey", String(options.sitekey));
      box.setAttribute("data-stub-id", id);
      Object.assign(box.style, { boxSizing: "border-box", width: compact ? "150px" : "100%", minWidth: compact ? "150px" : "300px", height: compact ? "140px" : "65px", border: "1px solid #5a5a66", borderRadius: "4px" });
      const frame = document.createElement("iframe");
      frame.src = "https://challenges.cloudflare.com/stub-frame";
      frame.title = "stub check";
      Object.assign(frame.style, { display: "block", border: "0", width: "100%", height: "100%" });
      box.appendChild(frame);
      container.appendChild(box);
      widgets.set(id, box);
      window.__stubSolve = () => options.callback(${JSON.stringify(stub.token)} + "-" + id + "-" + Math.random().toString(36).slice(2));
      if (!${stub.manual}) setTimeout(window.__stubSolve, 50);
      return id;
    },
    remove(id) {
      widgets.get(id)?.remove();
      widgets.delete(id);
    },
  };
})();`;
}

async function routeCloudflare(context: BrowserContext, stub: Stub, seen: string[]): Promise<void> {
  await context.route("https://challenges.cloudflare.com/**", async (route: Route) => {
    const url = route.request().url();
    seen.push(url);
    if (url.startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js")) {
      if (stub.kind === "missing") return route.abort();
      // Never answered, as a network that drops the request would leave it.
      if (stub.kind === "hangs") return new Promise<void>(() => {});
      return route.fulfill({ status: 200, contentType: "text/javascript", body: stubScript(stub) });
    }
    if (url === "https://challenges.cloudflare.com/stub-frame") return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>stub</title><body></body>" });
    return route.abort();
  });
}

/** A page in a fresh context as a visitor of its own, with Cloudflare's script routed to the stub. */
async function open(size: Size, at: string, stub: Stub, opts: { watch?: ConsoleWatch; prepare?: (page: Page) => void } = {}): Promise<{ context: BrowserContext; page: Page; ip: string; seen: string[] }> {
  const ip = visitorIp();
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, extraHTTPHeaders: { "cf-connecting-ip": ip } });
  const seen: string[] = [];
  await routeCloudflare(context, stub, seen);
  await context.route(`${server.origin}/turnstile.html`, (route) => (stub.kind === "stalls" ? new Promise<void>(() => {}) : route.fallback()));
  const page = await context.newPage();
  const watch = opts.watch ?? new ConsoleWatch();
  watch.attach(page);
  if (!opts.watch) consoles.push(watch);
  opts.prepare?.(page);
  await page.goto(server.origin + at);
  await page.locator("section, header").first().waitFor();
  return { context, page, ip, seen };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  if (size.width === 320 || size.width === 390) await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** Failures to a typed address from other clients, enough for the challenge. */
async function underAttack(email: string): Promise<void> {
  await db.query("insert into rate_events (key, at) select $1, now() - interval '1 second' from generate_series(1, 10)", [`signin:addr:${addressHmac(key, email)}`]);
}

/** The size the stub was asked to draw, once it has drawn, in the page or in the widget page. */
async function stubSize(page: Page): Promise<string> {
  return waitFor("the stub widget", async () => {
    for (const frame of page.frames()) {
      const size = await frame.locator("[data-stub-turnstile]").first().getAttribute("data-stub-turnstile", { timeout: 100 }).catch(() => null);
      if (size) return size;
    }
    return null;
  });
}

/** A frame's path, or "" for one that has not navigated yet, whose URL is empty. */
function framePath(url: string): string {
  return URL.canParse(url) ? new URL(url).pathname : "";
}

function widgetFrame(page: Page) {
  return waitFor("the widget page", () => page.frames().find((f) => framePath(f.url()) === "/turnstile.html") ?? null);
}

/** The JSON bodies the page posted to `path`. */
function posted(page: Page, path: string): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && framePath(req.url()) === path) bodies.push(JSON.parse(req.postData() ?? "{}") as Record<string, unknown>);
  });
  return bodies;
}

describe("flows", () => {
  test("Sign in to an address under attack: the check appears, solves itself, and the sign-in goes through", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("attacked") });
    await underAttack(account.email);
    const { context, page, ip, seen } = await open(PHONE, "/signin", { kind: "works", token: "solved", manual: false });
    try {
      assert.equal(seen.length, 0, "nothing loads from Cloudflare before the server asks");
      const bodies = posted(page, "/api/sign-in");
      const before = services.siteverify.length;
      await page.getByLabel("Email", { exact: true }).fill(account.email);
      await page.getByLabel("Password", { exact: true }).fill(account.password);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      assert.equal(bodies.length, 2, "once without a token, then once with the check's");
      assert.equal(bodies[0]?.turnstileToken, undefined);
      assert.match(String(bodies[1]?.turnstileToken), /^solved-stub-1-/);
      assert.deepEqual(services.siteverify.slice(before), [{ token: bodies[1]?.turnstileToken, ip }], "the server checked the token with the visitor's own address");
      assert.ok(seen.some((u) => u.startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js")));
      assert.ok(!page.frames().some((f) => framePath(f.url()) === "/turnstile.html"), "the widget stayed in the page");
    } finally {
      await context.close();
    }
  });

  test("open Sign up: the check shows from the start, and Send sign-up link waits for its token", async () => {
    const { context, page } = await open(PHONE, "/signup", { kind: "works", token: "solved", manual: true });
    try {
      const bodies = posted(page, "/api/sign-up");
      await page.getByText("Confirm you're a person to sign up.").waitFor();
      assert.equal(await stubSize(page), "flexible");
      const email = newAddress("checked");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.waitForTimeout(300);
      assert.equal(bodies.length, 0, "nothing goes out before the check gives a token");
      await page.evaluate(() => (globalThis as unknown as { __stubSolve(): void }).__stubSolve());
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      assert.equal(bodies.length, 1);
      assert.match(String(bodies[0]?.turnstileToken), /^solved-/);
      await waitFor("the sign-up link", () => devMails(MAIL_DIR).some((m) => m.to === email));
    } finally {
      await context.close();
    }
  });

  test("Sign up from an invite shows no check and loads nothing from Cloudflare", async () => {
    const invite = (await makeInvite(server)).slice(server.origin.length);
    const { context, page, seen } = await open(PHONE, invite, { kind: "works", token: "solved", manual: true });
    try {
      const bodies = posted(page, "/api/sign-up");
      const email = newAddress("invited");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      assert.equal(await page.getByText("Confirm you're a person to sign up.").count(), 0);
      assert.equal(bodies[0]?.turnstileToken, undefined);
      assert.equal(seen.length, 0);
    } finally {
      await context.close();
    }
  });

  test("a forced fallback moves the widget to the widget page under its own policy, takes its token, and ignores messages from another origin or another window", async () => {
    const watch = new ConsoleWatch();
    // Listening before the page loads, since the widget page can arrive before the first assertion.
    const policies: string[] = [];
    const listen = (page: Page) =>
      page.on("response", (res) => {
        if (framePath(res.url()) === "/turnstile.html") policies.push(res.headers()["content-security-policy"] ?? "");
      });
    const { context, page } = await open(PHONE, "/signup", { kind: "breaks", token: "solved", manual: true }, { watch, prepare: listen });
    try {
      const bodies = posted(page, "/api/sign-up");
      const frame = await widgetFrame(page);
      assert.equal(await stubSize(page), "flexible");
      assert.equal(await frame.locator("[data-stub-sitekey]").getAttribute("data-stub-sitekey"), SITE_KEY, "the widget page read the site key itself");
      await waitFor("the widget page's policy", () => policies.length > 0);
      assert.equal(
        policies[0],
        "default-src 'self'; img-src 'self'; connect-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self'; frame-src https://challenges.cloudflare.com; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      );
      assert.ok(watch.errors.some((e) => e.includes("TrustedHTML")), "the app's page refused the stub's innerHTML");

      const email = newAddress("framed");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      // A forged token from a page of another origin, and from another window of this one.
      const forged = { source: "hoard-turnstile", kind: "token", token: "solved-forged" };
      for (const origin of ["http://127.0.0.1:" + String(E2E_PORT), server.origin]) {
        const [popup] = await Promise.all([page.waitForEvent("popup"), page.evaluate((url) => void (globalThis as unknown as { open(u: string): unknown }).open(url), `${origin}/forged`)]);
        await popup.waitForLoadState();
        await popup.evaluate((message) => (globalThis as unknown as { opener: { postMessage(m: unknown, o: string): void } }).opener.postMessage(message, "*"), forged);
        await popup.close();
      }
      // And one from this page itself, which is no frame of its own.
      await page.evaluate((message) => (globalThis as unknown as { postMessage(m: unknown, o: string): void }).postMessage(message, "*"), forged);
      await page.waitForTimeout(300);
      assert.equal(bodies.length, 0, "no forged token went out");

      await frame.evaluate(() => (globalThis as unknown as { __stubSolve(): void }).__stubSolve());
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      assert.equal(bodies.length, 1);
      assert.match(String(bodies[0]?.turnstileToken), /^solved-stub-1-/, "the widget page's token");
      assert.notEqual(bodies[0]?.turnstileToken, "solved-forged");
      const unexpected = watch.errors.filter((e) => !e.includes("TrustedHTML") && !e.includes("Failed to load resource"));
      assert.deepEqual(unexpected, []);
    } finally {
      await context.close();
    }
  });
});

describe("the widget page's messages", () => {
  test("a message from the widget's own frame, once it shows a page of another origin, is ignored", async () => {
    const { context, page } = await open(PHONE, "/signup", { kind: "breaks", token: "solved", manual: true }, { watch: new ConsoleWatch() });
    try {
      const bodies = posted(page, "/api/sign-up");
      await widgetFrame(page);
      await page.getByLabel("Email", { exact: true }).fill(newAddress("forged"));
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      // The frame's own window, at Cloudflare's origin, which the page's policy lets it show.
      await page.evaluate(() => {
        const g = globalThis as unknown as { document: { querySelector(s: string): { src: string } | null } };
        const iframe = g.document.querySelector('iframe[src="/turnstile.html"]');
        if (iframe) iframe.src = "https://challenges.cloudflare.com/stub-frame";
      });
      const elsewhere = await waitFor("the frame at Cloudflare's origin", () => page.frames().find((f) => f.url() === "https://challenges.cloudflare.com/stub-frame" && f.parentFrame() === page.mainFrame()) ?? null);
      await elsewhere.evaluate(() => (globalThis as unknown as { parent: { postMessage(m: unknown, o: string): void } }).parent.postMessage({ source: "hoard-turnstile", kind: "token", token: "solved-forged" }, "*"));
      await page.waitForTimeout(300);
      assert.equal(bodies.length, 0, "no forged token went out");
    } finally {
      await context.close();
    }
  });
});

describe("each way Cloudflare's script can fail on the app's pages", () => {
  for (const kind of ["swallows", "throws", "unstarted"] as const) {
    test(`${kind}: the widget moves to the widget page, which draws it`, async () => {
      const watch = new ConsoleWatch();
      const { context, page } = await open(PHONE, "/signup", { kind, token: "solved", manual: true }, { watch });
      try {
        const frame = await widgetFrame(page);
        await frame.locator("[data-stub-turnstile]").waitFor();
        assert.equal(await page.locator("[data-stub-turnstile]").count(), 0, "nothing of the stub stays in the page");
      } finally {
        await context.close();
      }
    });
  }
});

for (const size of WIDTHS) {
  describe(`the check at ${size.width} px`, () => {
    test("Sign in: the check needed, refused, and Cloudflare not answering", async () => {
      // An address with no account is challenged the same way.
      const email = newAddress("guessed");
      await underAttack(email);
      const { context, page } = await open(size, "/signin", { kind: "works", token: "refused", manual: true });
      try {
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
        await page.getByRole("button", { name: "Sign in" }).click();
        await page.getByText("Confirm you're a person to sign in with this address.").waitFor();
        const drawn = await stubSize(page);
        if (size.width === 320) assert.equal(drawn, "compact");
        if (size.width === 768) assert.equal(drawn, "flexible");
        assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent), "Confirm you're a person to sign in with this address.", "focus goes to the check's words");
        await layoutOk(page, size, "sign-in-check");
        // The button waits for the check, and only a sign-in on its way is said to be one.
        await page.locator('form button[aria-busy="true"]').filter({ hasText: "Sign in" }).waitFor();
        await page.waitForTimeout(700);
        assert.ok(!(await page.locator("[data-hoard-working]").allTextContents()).includes("Signing in"));
        // A refused token: the words stay, and a fresh check takes its place.
        assert.equal(await page.locator("[data-stub-id]").getAttribute("data-stub-id"), "stub-1");
        await page.evaluate(() => (globalThis as unknown as { __stubSolve(): void }).__stubSolve());
        await page.locator('[data-stub-id="stub-2"]').waitFor();
        assert.equal(await page.locator("[data-stub-id]").count(), 1, "the refused check is gone");
        await page.getByText("Confirm you're a person to sign in with this address.").waitFor();
        await layoutOk(page, size, "sign-in-check-refused");
      } finally {
        await context.close();
      }

      const down = await open(size, "/signin", { kind: "works", token: "down", manual: false });
      try {
        await down.page.getByLabel("Email", { exact: true }).fill(email);
        await down.page.getByLabel("Password", { exact: true }).fill(PASSWORD);
        await down.page.getByRole("button", { name: "Sign in" }).click();
        await down.page.getByText("The check that keeps out bots isn't answering. Try again in a minute.").waitFor();
        await layoutOk(down.page, size, "sign-in-check-unavailable");
      } finally {
        await down.context.close();
      }
    });

    test("Sign up: the check, and a check that cannot load", async () => {
      const { context, page } = await open(size, "/signup", { kind: "works", token: "solved", manual: true });
      try {
        await page.getByText("Confirm you're a person to sign up.").waitFor();
        const drawn = await stubSize(page);
        if (size.width === 320) assert.equal(drawn, "compact");
        if (size.width === 768) assert.equal(drawn, "flexible");
        await layoutOk(page, size, "sign-up-check");
      } finally {
        await context.close();
      }

      const watch = new ConsoleWatch();
      const missing = await open(size, "/signup", { kind: "missing", token: "solved", manual: true }, { watch });
      try {
        await missing.page.getByText("The check that keeps out bots isn't answering. Try again in a minute.").waitFor();
        await missing.page.getByRole("button", { name: "Try again" }).waitFor();
        await layoutOk(missing.page, size, "sign-up-check-missing");
        assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      } finally {
        await missing.context.close();
      }
    });
  });
}

describe("a check that cannot start", () => {
  const UNAVAILABLE = "The check that keeps out bots isn't answering. Try again in a minute.";

  for (const form of ["Sign up", "Sign in"] as const) {
    test(`${form}: a script that failed to load offers Try again, which draws the check once Cloudflare answers, and the form goes through without a reload`, async () => {
      const stub: Stub = { kind: "missing", token: "solved", manual: false };
      const account = form === "Sign in" ? await emailedAccount(server, MAIL_DIR, { email: newAddress("retried") }) : null;
      if (account) await underAttack(account.email);
      // A watch of its own, since the failed loads are logged.
      const { context, page } = await open(PHONE, form === "Sign in" ? "/signin" : "/signup", stub, { watch: new ConsoleWatch() });
      try {
        const bodies = posted(page, form === "Sign in" ? "/api/sign-in" : "/api/sign-up");
        const email = account?.email ?? newAddress("retried");
        await page.getByLabel("Email", { exact: true }).fill(email);
        if (account) {
          await page.getByLabel("Password", { exact: true }).fill(account.password);
          await page.getByRole("button", { name: "Sign in" }).click();
        }
        await page.getByText(UNAVAILABLE).waitFor();
        await layoutOk(page, PHONE, `${form === "Sign in" ? "sign-in" : "sign-up"}-check-try-again`);

        stub.kind = "works";
        await page.getByRole("button", { name: "Try again" }).tap();
        assert.equal(await page.getByText(UNAVAILABLE).count(), 0, "the words go with the failure");
        assert.match(String(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent)), /^Confirm you're a person/, "focus goes to the check's words");
        await stubSize(page);
        if (account) {
          await page.getByRole("button", { name: "Sign in" }).click();
          await page.waitForURL(`${server.origin}/campaigns`);
        } else {
          await page.getByRole("button", { name: "Send sign-up link" }).tap();
          await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
        }
        assert.match(String(bodies.at(-1)?.turnstileToken), /^solved-/);
      } finally {
        await context.close();
      }
    });
  }

  for (const kind of ["hangs", "stalls"] as const) {
    test(`${kind === "hangs" ? "a script request that never answers" : "a widget page that never answers"} ends in the unavailable words within the deadline, and Try again recovers`, { timeout: 90_000 }, async () => {
      const stub: Stub = { kind, token: "solved", manual: false };
      const { context, page } = await open(PHONE, "/signup", stub, { watch: new ConsoleWatch() });
      try {
        const started = Date.now();
        await page.getByText(UNAVAILABLE).waitFor({ timeout: 40_000 });
        const waited = Date.now() - started;
        // The script's 10 seconds, then the widget page's own, or the widget page's alone.
        assert.ok(waited >= 8_000 && waited < 35_000, `${waited} ms`);
        stub.kind = "works";
        await page.getByRole("button", { name: "Try again" }).tap();
        await stubSize(page);
        await page.getByLabel("Email", { exact: true }).fill(newAddress("bounded"));
        await page.getByRole("button", { name: "Send sign-up link" }).tap();
        await page.getByText("for the next step.", { exact: false }).waitFor();
      } finally {
        await context.close();
      }
    });
  }
});

describe("a window that changes width", () => {
  for (const kind of ["works", "throws"] as const) {
    test(`${kind === "works" ? "in the page" : "in the widget page"}: the check redraws at the size its container now needs, and nothing overflows`, async () => {
      // The fallback logs the stub's failure, so that page has a watch of its own.
      const { context, page } = await open(WIDTHS[3], "/signup", { kind, token: "solved", manual: true }, kind === "throws" ? { watch: new ConsoleWatch() } : {});
      try {
        const drawn = (want: string) => waitFor(`a ${want} widget`, async () => ((await stubSize(page)) === want ? want : null));
        if (kind === "throws") await widgetFrame(page);
        await drawn("flexible");
        await page.setViewportSize({ width: WIDTHS[0].width, height: WIDTHS[0].height });
        await drawn("compact");
        assert.deepEqual(await checkSideways(page), [], "narrowed to 320 px");
        await shots.take(page, `sign-up-check-narrowed-${kind}-320`);
        await page.setViewportSize({ width: WIDTHS[3].width, height: WIDTHS[3].height });
        await drawn("flexible");
        assert.deepEqual(await checkSideways(page), [], "widened again");
      } finally {
        await context.close();
      }
    });
  }
});

describe("the pages' console", () => {
  test("no page with a working check logged an error or a warning, a Trusted Types or CSP refusal included", () => {
    for (const watch of consoles) {
      // Chrome logs every answer of 400 or more as a failed resource, such as the 403 that asks for the check.
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});

describe("without a key", () => {
  test("nothing loads from Cloudflare, and the pages' policy names no Cloudflare host", async () => {
    await server.stop();
    server = await startHoard({});
    const email = newAddress("plain");
    await underAttack(email);
    for (const at of ["/signin", "/signup"]) {
      const { context, page, seen } = await open(PHONE, at, { kind: "works", token: "solved", manual: false });
      try {
        const policy = (await page.request.get(server.origin + at)).headers()["content-security-policy"] ?? "";
        assert.ok(!policy.includes("cloudflare") && !policy.includes("frame-src"), policy);
        if (at === "/signin") {
          await page.getByLabel("Email", { exact: true }).fill(email);
          await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
          await page.getByRole("button", { name: "Sign in" }).click();
          await page.getByText("That email and password don't match. Check both and try again.").first().waitFor();
        } else {
          await page.getByRole("button", { name: "Send sign-up link" }).waitFor();
          assert.equal(await page.getByText("Confirm you're a person to sign up.").count(), 0);
        }
        assert.deepEqual(seen, [], at);
        assert.equal(page.frames().length, 1, at);
      } finally {
        await context.close();
      }
    }
  });
});
