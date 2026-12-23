import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { BrowserContext, Page } from "playwright-core";
import sharp from "sharp";
import type { Look } from "#shared/accounts.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign, newInvite } from "./campaigns.ts";
import { waitFor, type Server } from "./harness.ts";

/**
 * Every screen of the app with something in it, for the checks of the
 * interface's size and font (docs/design/m6-players.md, section 5.12): a
 * campaign whose name, page titles and one member's name are as long as
 * they may be, so whatever has to wrap or cut does.
 */

export type LookWorld = { dm: TestAccount; player: TestAccount; campaign: string; person: string; plain: string; /** `plain`'s text as it is stored, to put it back after a test wrote in it. */ plainBody: string };

/** A display name of 40 characters, the longest one may be. */
const LONG_NAME = "Bartholomew Quickfingers of the Low Road";

async function sessionOf(server: Server, account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

async function post<T>(server: Server, account: TestAccount, path: string, body?: unknown, method = "POST"): Promise<T> {
  const res = await fetch(`${server.origin}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), origin: server.origin, cookie: `hoard=${account.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(server, account) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** The look the account keeps, set through its route. */
export async function setLook(server: Server, account: TestAccount, look: Look): Promise<void> {
  await post(server, account, "/api/account/look", look);
}

const text = (words: string) => ({ type: "text", text: words });
const para = (...content: unknown[]) => ({ type: "paragraph", content });

export async function lookWorld(server: Server, db: pg.Pool): Promise<LookWorld> {
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const player = await signedUpAccount(server, { displayName: LONG_NAME });
  const campaign = (await newCampaign(server, dm, longCampaignName())).id;
  await newCampaign(server, dm, "Lanterns of Vel");
  await addMember(campaign, player.email, "player");
  await newInvite(server, dm, campaign);
  const pages = `/api/campaigns/${campaign}/pages`;
  const make = async (type: string, title: string) => (await post<{ page: { id: string } }>(server, dm, pages, { type, title })).page.id;
  const place = await make("place", "The Docks of Saltmere");
  const faction = await make("faction", "The Order of the Drowned Bells and the Lantern Road");
  const person = await make("person", "Mira the Harbormaster of Saltmere and Keeper of the Drowned Bells of Vellmoor");
  const plain = await make("lore", "The Tide Tables");
  const gone = await make("item", "The Broken Lantern");

  const drawn = await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 60, g: 110, b: 200 } } })
    .composite([{ input: { create: { width: 600, height: 400, channels: 3, background: { r: 210, g: 170, b: 50 } } }, left: 600, top: 400 }])
    .png()
    .toBuffer();
  const sent = await fetch(`${server.origin}${pages}/${person}/images`, {
    method: "POST",
    headers: { "content-type": "image/png", origin: server.origin, "sec-fetch-site": "same-origin", cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: await sessionOf(server, dm) },
    body: new Uint8Array(drawn),
  });
  if (!sent.ok) throw new Error(`an upload answered ${sent.status}: ${await sent.text()}`);
  const image = ((await sent.json()) as { image: { id: string } }).image.id;
  await post(server, dm, `${pages}/${person}/cover`, { cover: { image, x: 0.5, y: 0.5, description: "The harbor at noon" } });
  await post(server, dm, `${pages}/${person}/properties`, { otherNames: ["Harbormaster", "The Lantern Widow of the Low Road"], otherNamesBase: [], fields: { status: "missing", location: [{ pageId: place }], factions: [{ pageId: faction }] } });

  const link = randomUUID();
  const save = async (page: string, content: unknown[], newLinks: Record<string, string> = {}) => {
    const { rows } = await db.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page]);
    await post(server, dm, `${pages}/${page}/body`, { baseRev: rows[0]!.body_rev, saveId: randomUUID(), doc: { type: "doc", content }, newLinks });
  };
  await save(
    person,
    [
      { type: "heading", attrs: { level: 2 }, content: [text("What the party knows")] },
      para(text("She keeps the ledger of every ship that docks after dark, and "), { type: "pageMention", attrs: { link, text: "The Docks of Saltmere" } }, text(" pays her to forget some of them.")),
      { type: "bulletList", content: [{ type: "listItem", content: [para(text("Owes the Order a favor"))] }, { type: "listItem", content: [para(text("Never sleeps through a bell"))] }] },
      { type: "image", attrs: { asset: image, alt: "The harbor at noon" } },
      { type: "secret", attrs: { id: randomUUID() }, content: [para(text("She rang the bells the night the lantern road went dark."))] },
      para(text("Ask her about the tide tables.")),
    ],
    { [link]: place },
  );
  await save(plain, Array.from({ length: 30 }, (_, i) => para(text(`Line ${i + 1}. The tide turns at the third bell and the harbor empties by the fifth, so nobody sails between them.`))));
  await post(server, dm, `${pages}/${place}/audience`, { audience: "party" });
  await post(server, dm, `${pages}/${person}/audience`, { audience: "party" });
  await post(server, dm, `${pages}/${gone}`, undefined, "DELETE");
  const { rows } = await db.query<{ body: unknown }>("select body from pages where id = $1", [plain]);
  return { dm, player, campaign, person, plain, plainBody: JSON.stringify(rows[0]!.body) };
}

/** One screen: who sees it, where it is, what shows once it is ready, and what is pressed to open what lies over it. */
export type LookScreenshot = { name: string; as: "dm" | "player" | "nobody"; path: string; open?: (page: Page) => Promise<void> };

const main = (page: Page) => page.locator("main").first();

export function lookScreens(w: LookWorld): LookScreenshot[] {
  const at = `/c/${w.campaign}`;
  const editing = (page: Page) => page.getByRole("textbox", { name: "Page text" }).waitFor();
  return [
    { name: "sign-in", as: "nobody", path: "/signin" },
    { name: "sign-up", as: "nobody", path: "/signup" },
    { name: "forgot", as: "nobody", path: "/forgot" },
    { name: "reset", as: "nobody", path: "/reset" },
    { name: "confirm", as: "nobody", path: "/confirm" },
    { name: "welcome", as: "nobody", path: "/welcome" },
    { name: "join-signed-out", as: "nobody", path: "/join" },
    { name: "campaigns", as: "dm", path: "/campaigns" },
    { name: "new-campaign", as: "dm", path: "/campaigns/new" },
    { name: "join", as: "dm", path: "/join" },
    { name: "account", as: "dm", path: "/account", open: (page) => page.getByText("This device").first().waitFor() },
    { name: "home", as: "dm", path: at },
    { name: "people", as: "dm", path: `${at}/people` },
    { name: "sessions-empty", as: "dm", path: `${at}/sessions` },
    { name: "new-page", as: "dm", path: `${at}/pages/new` },
    { name: "members", as: "dm", path: `${at}/members` },
    { name: "who-knows-what", as: "dm", path: `${at}/who-knows-what` },
    { name: "settings", as: "dm", path: `${at}/settings` },
    { name: "trash", as: "dm", path: `${at}/trash` },
    { name: "page", as: "dm", path: `${at}/pages/${w.person}`, open: editing },
    { name: "page-plain", as: "dm", path: `${at}/pages/${w.plain}`, open: editing },
    { name: "player-home", as: "player", path: at },
    { name: "player-page", as: "player", path: `${at}/pages/${w.person}`, open: (page) => page.getByRole("img", { name: "The harbor at noon" }).first().waitFor() },
  ];
}

const press = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).first().click();
/** The editor's cursor at the start of a new line at the end of the page's text. */
async function newLine(page: Page): Promise<void> {
  const text = page.getByRole("textbox", { name: "Page text" });
  await page.getByRole("toolbar", { name: "Formatting" }).waitFor();
  await text.locator("p").last().click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.press("Enter");
}

/** What opens over a screen, or grows inside it: menus, sheets, pickers and steps. `open` starts from the screen as `showScreen()` leaves it. */
export type LookLayer = { name: string; screen: string; phoneOnly?: boolean; open: (page: Page) => Promise<void> };

export const LOOK_LAYERS: readonly LookLayer[] = [
  {
    name: "index",
    screen: "people",
    phoneOnly: true,
    async open(page) {
      await press(page, "Menu");
      await page.getByRole("dialog", { name: "Index" }).waitFor();
    },
  },
  {
    name: "account-menu",
    screen: "home",
    async open(page) {
      await press(page, /^Account: /);
      await page.getByRole("button", { name: "Sign out" }).waitFor();
    },
  },
  {
    name: "qr-code",
    screen: "home",
    async open(page) {
      await press(page, "Make invite link");
      await press(page, "Show QR code");
      await page.getByRole("dialog").waitFor();
    },
  },
  {
    name: "remove-member",
    screen: "members",
    async open(page) {
      await press(page, /^Remove/);
      await page.getByRole("button", { name: "Cancel" }).waitFor();
    },
  },
  {
    name: "delete-now",
    screen: "trash",
    async open(page) {
      await press(page, /^Delete now/);
      await page.getByRole("button", { name: "Cancel" }).waitFor();
    },
  },
  {
    name: "who-sees",
    screen: "page",
    async open(page) {
      await press(page, /^Who sees this page: /);
      await page.getByRole("dialog", { name: /^Who sees / }).waitFor();
    },
  },
  {
    name: "page-menu",
    screen: "page",
    async open(page) {
      await press(page, "Page actions");
      await page.getByRole("button", { name: "Preview as…" }).waitFor();
    },
  },
  {
    name: "preview-as",
    screen: "page",
    async open(page) {
      await press(page, "Page actions");
      await press(page, "Preview as…");
      await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: /Viewer/ }).waitFor();
    },
  },
  {
    name: "cover-menu",
    screen: "page",
    async open(page) {
      await press(page, "Cover");
      await page.getByRole("button", { name: "Remove cover" }).waitFor();
    },
  },
  {
    name: "cover-move",
    screen: "page",
    async open(page) {
      await press(page, "Cover");
      await press(page, "Move");
      await page.locator("[data-cover-move]").waitFor();
    },
  },
  {
    name: "add-image",
    screen: "page-plain",
    async open(page) {
      await newLine(page);
      await press(page, "Image");
      await page.getByRole("button", { name: "Choose a picture" }).waitFor();
    },
  },
  {
    name: "blocks",
    screen: "page-plain",
    async open(page) {
      await newLine(page);
      await page.keyboard.type("/");
      await page.getByRole("listbox", { name: "Blocks" }).waitFor();
    },
  },
  {
    name: "mention",
    screen: "page-plain",
    async open(page) {
      await newLine(page);
      await page.keyboard.type("@The");
      await page.getByRole("listbox", { name: "Pages" }).waitFor();
    },
  },
];

/** Opens a screen and waits until it has drawn what it holds, in its own font. */
export async function showScreen(page: Page, server: Server, screen: LookScreenshot): Promise<void> {
  await page.goto(server.origin + screen.path);
  await main(page).waitFor();
  await screen.open?.(page);
  await waitFor(`${screen.name} to stop loading`, async () => (await page.getByText(/^(Loading|Checking)/).count()) === 0);
  await settledLook(page);
}

/** Once the fonts the page now asks for are in, and it has drawn in them. */
export async function settledLook(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const w = globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } }; requestAnimationFrame(run: () => void): number };
    const frame = () => new Promise<void>((resolve) => w.requestAnimationFrame(() => resolve()));
    await frame();
    await frame();
    await w.document.fonts.ready;
    await frame();
  });
}

/** Draws `look` as a choice in another tab of this browser does: the device's copy changes, and the page hears of it. */
export async function lookFromAnotherTab(page: Page, look: Look): Promise<void> {
  await page.evaluate((next) => {
    const w = globalThis as unknown as { localStorage: Storage; dispatchEvent(e: unknown): boolean; StorageEvent: new (type: string, init: object) => unknown };
    const usual = next.scale === 100 && !next.easyFont;
    const value = usual ? null : JSON.stringify(next);
    if (value === null) w.localStorage.removeItem("hoard.look");
    else w.localStorage.setItem("hoard.look", value);
    w.dispatchEvent(new w.StorageEvent("storage", { key: "hoard.look", newValue: value }));
  }, look);
  await settledLook(page);
}

/** Signs `context` in as the screen's account, or as nobody. */
export async function screenAccount(context: BrowserContext, server: Server, w: LookWorld, screen: LookScreenshot): Promise<void> {
  await context.clearCookies();
  if (screen.as !== "nobody") await useSession(context, server, screen.as === "dm" ? w.dm : w.player);
}
