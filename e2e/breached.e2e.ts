import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { admin, clearLoopbackLimits, emailedAccount, newAddress, visitorIp } from "./accounts.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, ROOT, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";
import { startServices, type Services } from "./services.ts";

/**
 * The breached-password check in the browser (docs/design/m1-accounts.md,
 * sections 6, 7 and 11, Password rules and Narrow screens): on a server
 * with PWNED_PASSWORDS=1, Reset password refuses a password the range API
 * counts with Appendix F's `breached` words, under the field, at 320, 360,
 * 390 and 768 px, and takes another. The range API is a stub on this
 * machine (e2e/services.ts), which the server's lookup reaches through a
 * CONNECT proxy, as the strict egress port's would.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const BREACHED_WORDS = "That password has turned up in a data breach. Pick another.";

const WORK = path.join(ROOT, "test-results", "e2e-breached", randomUUID());
const MAIL_DIR = path.join(WORK, "mail");
const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let services: Services;
let server: Server;
let browser: Browser;
const consoles: ConsoleWatch[] = [];

before(async () => {
  services = await startServices(WORK);
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { DEV_MAIL_DIR: MAIL_DIR, TRUST_CF_CONNECTING_IP: "1", PWNED_PASSWORDS: "1", ...services.serverEnv } });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await server?.stop();
  await services?.close();
  rmSync(WORK, { recursive: true, force: true });
});

async function open(size: Size, at: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, extraHTTPHeaders: { "cf-connecting-ip": visitorIp() } });
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await page.goto(server.origin + at);
  await page.locator("section, header").first().waitFor();
  return { context, page };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  if (size.width === 320 || size.width === 390) await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

for (const size of WIDTHS) {
  describe(`Reset password at ${size.width} px`, () => {
    test("a breached password is refused with its words, and another is taken", async () => {
      const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("leaked") });
      const link = (await admin(server, ["reset-link", account.email], { DEV_MAIL_DIR: MAIL_DIR })).split("\n").find((line) => line.includes("/reset#token="))?.trim() ?? "";
      const leaked = `leaked-${randomUUID()}`;
      services.breach(leaked);
      const { context, page } = await open(size, link.slice(server.origin.length));
      try {
        await page.getByRole("heading", { name: "Reset password" }).waitFor();
        const from = services.ranges.length;
        await page.getByLabel("New password", { exact: true }).fill(leaked);
        await page.getByRole("button", { name: "Save password" }).click();
        await page.getByText(BREACHED_WORDS).first().waitFor();
        assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id), "password", "focus goes to the field");
        const key = createHash("sha1").update(leaked, "utf8").digest("hex").toUpperCase();
        assert.deepEqual(services.ranges.slice(from), [{ prefix: key.slice(0, 5), padding: true }], "the prefix alone, asking for padding");
        await layoutOk(page, size, "reset-breached");

        await page.getByRole("button", { name: "Use a suggested password" }).click();
        await page.getByRole("button", { name: "Save password" }).click();
        await page.waitForURL(`${server.origin}/signin`);
        await page.getByText("Password saved. Every device is signed out. Sign in with your new password.").waitFor();
      } finally {
        await context.close();
      }
    });
  });
}

describe("the pages' console", () => {
  test("no page logged an error or a warning, a Trusted Types or CSP refusal included", () => {
    // Chrome logs every answer of 400 or more as a failed resource, such as the refused password's.
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
