import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";
import { PAGE_SESSION_HEADER, type Page as PageAnswer } from "#shared/pages.ts";
import { clearLoopbackLimits, newAddress, pageHeaders, PASSWORD, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, newCampaign, newInvite } from "./campaigns.ts";
import { DATABASE_URL, E2E_PORT, launchBrowser, startServer, tapTwice, waitFor, type Server } from "./harness.ts";

/**
 * A request that waits behind another one, while a second tab signs another
 * account in (docs/design/m3-pages.md, D-261202-34). The cookie is the
 * device's, so the request goes out with the new account's. It has to name
 * the session its screen began under, and the server then refuses it.
 *
 * The first tab hears nothing of the sign-in, as one the browser has put to
 * sleep. A tab that hears of it drops what waits by itself, which would
 * hide a request that names the wrong session.
 */

const WINDOW = { width: 1280, height: 900 };
const STOPPED = "Another sign-in took over this device, so this page stopped. Reload to carry on.";

let server: Server;
let browser: Browser;
let db: pg.Pool;

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

type Told = (event: unknown) => void;
type Tab = {
  BroadcastChannel: { prototype: object };
  addEventListener(type: string, listener: (event: { stopImmediatePropagation(): void }) => void): void;
};

/** Keeps a tab from hearing of any other. Runs in the page before the app, so it names nothing outside itself. */
function deaf(): void {
  const tab = globalThis as unknown as Tab;
  Object.defineProperty(tab.BroadcastChannel.prototype, "onmessage", { configurable: true, set: (_: Told) => undefined });
  tab.addEventListener("storage", (event) => event.stopImmediatePropagation());
}

/** Two DMs of one campaign, and the first one's session as their pages name it. */
async function twoDms() {
  await clearLoopbackLimits();
  const [wren, odo] = [await signedUpAccount(server, { displayName: "Wren" }), await signedUpAccount(server, { email: newAddress("odo"), displayName: "Odo" })];
  const { id } = await newCampaign(server, wren, "Lanterns of Vel");
  await addMember(id, odo.email, "dm");
  const headers = await pageHeaders(server, wren);
  return { wren, odo, id, headers, session: headers[PAGE_SESSION_HEADER]! };
}

/** A tab of its own device that hears of no other, at `path`, signed in as `account`. */
async function deafTab(account: TestAccount, path: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: WINDOW });
  await useSession(context, server, account);
  const page = await context.newPage();
  await page.addInitScript(deaf);
  await page.goto(server.origin + path);
  await page.getByRole("button", { name: `Account: ${account.displayName}`, exact: true }).waitFor();
  return { context, page };
}

/** `from` signs out and `to` signs in, both in a second tab of the device. */
async function takeOver(context: BrowserContext, from: TestAccount, to: TestAccount): Promise<void> {
  const other = await context.newPage();
  await other.goto(`${server.origin}/campaigns`);
  await other.getByRole("button", { name: `Account: ${from.displayName}`, exact: true }).click();
  const signOut = other.getByRole("button", { name: "Sign out", exact: true });
  // It asks first while the first tab's write has no answer, since the device still keeps a copy of it.
  const asks = (await signOut.getAttribute("aria-expanded")) !== null;
  await signOut.click();
  if (asks) await other.getByRole("button", { name: "Sign out anyway", exact: true }).click();
  await other.waitForURL(`${server.origin}/signin`);
  await other.getByLabel("Email", { exact: true }).fill(to.email);
  await other.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await other.getByRole("button", { name: "Sign in", exact: true }).click();
  await other.getByRole("button", { name: `Account: ${to.displayName}`, exact: true }).waitFor();
}

/** Lets the first request that `matches` reach the server and holds its answer. Notes every such request the page sends. */
async function holdFirstAnswer(page: Page, matches: (request: Request) => boolean): Promise<{ sent: Request[]; answered: () => boolean; letGo: () => void }> {
  const sent: Request[] = [];
  let answered = false;
  let letGo = (): void => undefined;
  const held = new Promise<void>((resolve) => (letGo = resolve));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (!matches(request)) return route.fallback();
    sent.push(request);
    if (sent.length > 1) return route.fallback();
    const response = await route.fetch();
    answered = true;
    await held;
    await route.fulfill({ response });
  });
  return { sent, answered: () => answered, letGo };
}

/**
 * The second request waits while `to` signs in in another tab, then goes by
 * itself, names the session its screen began under, and is refused.
 */
async function refusedAfterItsWait(tab: { context: BrowserContext; page: Page }, of: { session: string; from: TestAccount; to: TestAccount }, out: Awaited<ReturnType<typeof holdFirstAnswer>>): Promise<void> {
  assert.equal(out.sent.length, 1, "the second one waits");
  await takeOver(tab.context, of.from, of.to);
  assert.equal(await tab.page.getByRole("button", { name: `Account: ${of.from.displayName}`, exact: true }).count(), 1, "the first tab has not heard");
  out.letGo();
  const second = await waitFor("the request that waited", () => out.sent[1] ?? null);
  assert.equal(await second.headerValue(PAGE_SESSION_HEADER), of.session);
  const answer = await second.response();
  assert.deepEqual([answer?.status(), await answer?.json()], [409, { error: "session_changed" }]);
  await tab.page.getByText(STOPPED, { exact: true }).waitFor();
  assert.equal(out.sent.length, 2, "nothing else goes");
}

describe("a request that waited while another account signed in in a second tab is refused", () => {
  test("a Revoke behind the invite's new code", async () => {
    const { wren, odo, id, session } = await twoDms();
    await newInvite(server, wren, id);
    const tab = await deafTab(wren, `/c/${id}/members`);
    try {
      const invites = tab.page.getByRole("region", { name: "Invites that still work" });
      const revoke = invites.getByRole("button", { name: /^Revoke/ });
      await revoke.waitFor();
      const out = await holdFirstAnswer(tab.page, (request) => request.method() !== "GET" && /\/invites\/[^/]+(\/code)?$/.test(request.url()));
      await invites.getByRole("button", { name: "New code", exact: true }).click();
      await waitFor("the new code made", out.answered);
      await tapTwice(revoke);
      await waitFor("the Revoke's wait", async () => (await revoke.getAttribute("aria-busy")) === "true");
      await refusedAfterItsWait(tab, { session, from: wren, to: odo }, out);
      assert.equal(out.sent[1]!.method(), "DELETE");
      const { rows } = await db.query<{ live: boolean }>("select revoked_at is null as live from campaign_invites where campaign_id = $1", [id]);
      assert.deepEqual(rows, [{ live: true }]);
    } finally {
      await tab.context.close();
    }
  });

  // A text or a choice is the page's copy's on the device, which ends with its sign-in, so a waiting one never goes at all.
  test("an only-you list of pages emptied behind another field's write", async () => {
    const { wren, odo, id, headers, session } = await twoDms();
    const act = async <T>(path: string, body: unknown): Promise<T> => {
      const res = await fetch(`${server.origin}/api/campaigns/${id}/pages${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.ok(res.ok, `${path} answered ${res.status}`);
      return (await res.json()) as T;
    };
    const { page: marrow } = await act<{ page: PageAnswer }>("", { type: "person", title: "Marrow" });
    const { page: saltmere } = await act<{ page: PageAnswer }>("", { type: "place", title: "Saltmere" });
    await act(`/${marrow.id}/properties`, { trueValues: { location: [{ pageId: saltmere.id }] } });
    const tab = await deafTab(wren, `/c/${id}/pages/${marrow.id}`);
    try {
      const panel = await detailsOf(tab.page);
      const change = panel.getByRole("button", { name: "Change Location, only the DMs", exact: true });
      await change.waitFor();
      const out = await holdFirstAnswer(tab.page, (request) => request.method() === "POST" && request.url().endsWith("/properties"));
      await panel.getByRole("button", { name: "Add Status", exact: true }).click();
      await panel.getByLabel("Status", { exact: true }).selectOption("alive");
      await waitFor("the first write stored", out.answered);
      // The copy's later write would find its sign-in ended, and the tab would hear of it before its request goes.
      await waitFor("the first write in the device's copy", () => tab.page.evaluate(() => Object.entries((globalThis as unknown as { localStorage: Record<string, string> }).localStorage).some(([key, value]) => key.startsWith("hoard.draft.") && value.includes("alive"))));
      await change.click();
      await panel.getByRole("button", { name: "None, which empties Location, only the DMs", exact: true }).click();
      await waitFor("the page says that it waits", async () => (await tab.page.getByRole("status", { name: "Autosave" }).textContent()) === "Saving…");
      await refusedAfterItsWait(tab, { session, from: wren, to: odo }, out);
      const { rows } = await db.query<{ part: string }>("select part from page_true_values where page_id = $1", [marrow.id]);
      assert.deepEqual(rows, [{ part: "location" }]);
    } finally {
      await tab.context.close();
    }
  });

  test("an interface size behind the one chosen before it", async () => {
    const { wren, odo, session } = await twoDms();
    const tab = await deafTab(wren, "/account");
    try {
      const size = (scale: number) => tab.page.getByRole("radio", { name: `${scale}%`, exact: true });
      const out = await holdFirstAnswer(tab.page, (request) => request.url().endsWith("/api/account/look"));
      await size(115).click();
      await waitFor("the first size stored", out.answered);
      await size(130).click();
      await refusedAfterItsWait(tab, { session, from: wren, to: odo }, out);
      const scale = async (account: TestAccount) => (await db.query<{ scale: number }>("select ui_scale as scale from users where email = $1", [account.email])).rows[0]!.scale;
      assert.deepEqual([await scale(wren), await scale(odo)], [115, 100]);
    } finally {
      await tab.context.close();
    }
  });
});
