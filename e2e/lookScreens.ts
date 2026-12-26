import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { BrowserContext, Locator, Page } from "playwright-core";
import sharp from "sharp";
import type { Look } from "#shared/accounts.ts";
import { CLOSE, LIVE_VERSION } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { LIVE_WORDS } from "../client/lib/liveWords.ts";
import type { OidcProvider, Person } from "../server/fixtures/oidcProvider.ts";
import { newAddress, signedUpAccount, useSession, visitorIp, type TestAccount } from "./accounts.ts";
import { addMember, detailsOf, invitePanel, longCampaignName, newCampaign, newInvite } from "./campaigns.ts";
import { openLine, waitFor, type Server } from "./harness.ts";

/**
 * Every screen of the app with something in it, for the checks of the
 * interface's size and font (docs/design/m6-players.md, section 5.12): a
 * campaign whose name, page titles and one member's name are as long as
 * they may be, so whatever has to wrap or cut does. The server has a
 * sign-in provider (docs/design/sso.md), whose name and people are as long.
 */

/** The settings of a server with `provider`, which makes an account for whoever it knows, so every screen offers it. */
export const providerSettings = (provider: OidcProvider): Record<string, string> => ({
  OIDC_ISSUER: provider.issuer,
  OIDC_CLIENT_ID: provider.clientId,
  OIDC_CLIENT_SECRET: provider.clientSecret ?? "",
  OIDC_PROVIDER_NAME: PROVIDER_NAME,
  OIDC_AUTO_CREATE: "true",
  // Each screen has a client address of its own (`screenAccount()`).
  TRUST_CF_CONNECTING_IP: "1",
});
/** About as long as a provider's name may be. */
export const PROVIDER_NAME = "The Lantern Guild's Shared Sign-in Porch";

/** An account linked at the provider, and the person there. */
type Linked = { account: TestAccount; person: Person };

export type LookWorld = { provider: OidcProvider; /** With a password too. */ linked: Linked; /** With no password, so the provider confirms its changes. */ bare: Linked; /** The path of a campaign's invite. */ invite: string; /** Ends each confirmation at the provider, which lasts longer than its screen. */ endProofs: () => Promise<unknown>; dm: TestAccount; player: TestAccount; campaign: string; /** A campaign at its first steps, with no page and no other member. */ fresh: string; person: string; plain: string; /** `plain`'s text as it is stored, to put it back after a test wrote in it. */ plainBody: string };

/** A display name of 40 characters, the longest one may be. */
const LONG_NAME = "Bartholomew Quickfingers of the Low Road";

async function sessionOf(server: Server, account: TestAccount): Promise<string> {
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } });
  return ((await res.json()) as { sessionId: string }).sessionId;
}

export async function post<T>(server: Server, account: TestAccount, path: string, body?: unknown, method = "POST"): Promise<T> {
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

/** Somebody new at the provider, whose name there and address are about as long as they may be. */
function stranger(): Person {
  return { sub: randomUUID(), name: "Bree Tealeaf-Lanternhouse of the Northern Fens and Marshes", preferred_username: "bree-of-the-very-long-lantern-name".repeat(6), email: newAddress("a".repeat(55)), email_verified: true };
}

async function linkedAccount(server: Server, db: pg.Pool, provider: OidcProvider): Promise<Linked> {
  const account = await signedUpAccount(server, { displayName: "Bree" });
  const person = stranger();
  await db.query("insert into sso_identities (issuer, subject, user_id, label) select $1, $2, id, $3 from users where email = $4", [provider.issuer, person.sub, person.preferred_username, account.email]);
  return { account, person };
}

export async function lookWorld(server: Server, db: pg.Pool, provider: OidcProvider): Promise<LookWorld> {
  const dm = await signedUpAccount(server, { displayName: "Ash" });
  const player = await signedUpAccount(server, { displayName: LONG_NAME });
  const campaign = (await newCampaign(server, dm, longCampaignName())).id;
  const fresh = (await newCampaign(server, dm, "Lanterns of Vel")).id;
  await addMember(campaign, player.email, "player");
  const invited = new URL((await newInvite(server, dm, campaign)).link);
  const [linked, bare] = [await linkedAccount(server, db, provider), await linkedAccount(server, db, provider)];
  await db.query("update users set password_hash = null where email = $1", [bare.account.email]);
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
  // The longest words a list has for when a page changed.
  await db.query("update pages set updated_at = now() - interval '23 minutes' where campaign_id = $1", [campaign]);
  const { rows } = await db.query<{ body: unknown }>("select body from pages where id = $1", [plain]);
  return { provider, linked, bare, invite: invited.pathname + invited.hash, endProofs: () => db.query("delete from sso_proofs"), dm, player, campaign, fresh, person, plain, plainBody: JSON.stringify(rows[0]!.body) };
}

/** One screen: who sees it, where it is, what shows once it is ready, and what is pressed to open what lies over it. */
export type LookScreenshot = { name: string; as: "dm" | "player" | "linked" | "bare" | "nobody"; path: string; open?: (page: Page) => Promise<void> };

const main = (page: Page) => page.locator("main").first();

export function lookScreens(w: LookWorld): LookScreenshot[] {
  const at = `/c/${w.campaign}`;
  const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).first();
  /** Goes to the provider by the button that `press` names, and comes back as `person`, or without having agreed. */
  const trip = async (page: Page, press: string, person: Person, choice: "agree" | "cancel" = "agree") => {
    w.provider.person = person;
    w.provider.signedInAt = Math.floor(Date.now() / 1_000);
    await button(page, press).click();
    await page.getByRole("heading", { name: "Test provider" }).waitFor();
    await page.locator(`#${choice}`).click();
  };
  const [signIn, another] = [`Sign in with ${PROVIDER_NAME}`, `Use another ${PROVIDER_NAME} account`];
  const link = async (page: Page, person: Person) => {
    await accountLine(page, "Single sign-on");
    await page.getByRole("region", { name: "Single sign-on" }).getByLabel("Current password").fill(w.player.password);
    await trip(page, `Link ${PROVIDER_NAME}`, person);
  };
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
    { name: "account", as: "dm", path: "/account", open: (page) => devicesCounted(page) },
    {
      name: "account-open",
      as: "dm",
      path: "/account",
      async open(page) {
        for (const line of await page.getByRole("heading", { level: 2 }).getByRole("button").all()) await line.click();
        await page.getByText("This device").first().waitFor();
      },
    },
    { name: "home", as: "dm", path: at },
    { name: "day-one", as: "dm", path: `/c/${w.fresh}` },
    { name: "people", as: "dm", path: `${at}/people` },
    { name: "sessions-empty", as: "dm", path: `${at}/sessions` },
    { name: "new-page", as: "dm", path: `${at}/pages/new` },
    { name: "members", as: "dm", path: `${at}/members`, open: async (page) => void (await invitePanel(page)) },
    { name: "who-knows-what", as: "dm", path: `${at}/who-knows-what` },
    { name: "settings", as: "dm", path: `${at}/settings` },
    { name: "trash", as: "dm", path: `${at}/trash` },
    { name: "page", as: "dm", path: `${at}/pages/${w.person}`, open: textWritable },
    { name: "page-plain", as: "dm", path: `${at}/pages/${w.plain}`, open: textWritable },
    { name: "player-home", as: "player", path: at },
    { name: "player-page", as: "player", path: `${at}/pages/${w.person}`, open: (page) => page.getByRole("img", { name: "The harbor at noon" }).first().waitFor() },
    // The provider's. A trip leaves its question in the tab, which `/sso` would show, so the one that found nothing comes first.
    { name: "sso-nothing", as: "nobody", path: "/sso", open: (page) => button(page, "Try again").waitFor() },
    {
      name: "sso-cancelled",
      as: "nobody",
      path: "/signin",
      async open(page) {
        await trip(page, signIn, stranger(), "cancel");
        await page.getByText(/was cancelled\.$/).waitFor();
      },
    },
    {
      name: "sso-question-new",
      as: "nobody",
      path: "/signin",
      async open(page) {
        const person = stranger();
        await trip(page, signIn, person);
        await trip(page, another, person);
        await page.getByText(/^Still /).waitFor();
      },
    },
    {
      name: "sso-sign-up-to-join",
      as: "nobody",
      path: w.invite,
      async open(page) {
        await page.getByRole("link", { name: "Sign up to join" }).click();
        await button(page, signIn).waitFor();
      },
    },
    {
      name: "sso-question-join",
      as: "nobody",
      path: w.invite,
      async open(page) {
        await page.getByRole("link", { name: "Sign up to join" }).click();
        await trip(page, signIn, stranger());
        await button(page, "Make a new account").waitFor();
      },
    },
    {
      name: "sso-question-link",
      as: "player",
      path: "/account",
      async open(page) {
        await link(page, stranger());
        await button(page, "Link").waitFor();
      },
    },
    {
      name: "sso-taken",
      as: "player",
      path: "/account",
      async open(page) {
        await link(page, w.linked.person);
        await page.getByText(/is already linked to another account here/).waitFor();
      },
    },
    { name: "sso-linked", as: "linked", path: "/account", open: async (page) => (await accountLine(page, "Single sign-on"), await button(page, "Unlink").waitFor()) },
    { name: "sso-confirm", as: "bare", path: "/account", open: async (page) => (await accountLine(page, "Email"), await button(page, `Confirm with ${PROVIDER_NAME}`).waitFor()) },
    {
      name: "sso-confirmed",
      as: "bare",
      path: "/account",
      async open(page) {
        await accountLine(page, "Email");
        await trip(page, `Confirm with ${PROVIDER_NAME}`, w.bare.person);
        await page.getByText("Confirmed. Make this change within 5 minutes.").waitFor();
      },
    },
  ];
}

/** The Account page has read everything its lines say once the last one tells how many devices are signed in. */
export const devicesCounted = (page: Page) => page.getByRole("region", { name: "Signed-in devices", exact: true }).getByRole("heading").getByText(/^\d+$/).waitFor();
/** Opens one line of the Account page. */
const accountLine = (page: Page, name: string) => openLine(page.getByRole("region", { name, exact: true }));
const press = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).first().click();
/**
 * Once the page's text takes a press. It shows before that, read only, while the page is taken up. A page left with edits
 * still on the device first sends them and reads itself again, and then shows its text in an editor made anew. A press
 * before that puts no cursor in the text, so a phone's bar would never come.
 */
export const textWritable = (page: Page) => page.getByRole("textbox", { name: "Page text" }).and(page.locator('[contenteditable="true"]')).waitFor();
/** The editor's cursor at the start of a new line at the end of the page's text. */
export async function newLine(page: Page): Promise<void> {
  await page.getByRole("textbox", { name: "Page text" }).locator("p").last().click();
  // A phone has the bar only while its writer writes.
  await page.getByRole("toolbar", { name: "Formatting" }).waitFor();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  // The editor hears where the caret went from an event the browser sends a moment later. A script's Enter can be quicker
  // than that, which no hand is, and would break the line the caret was in before.
  await settledLook(page);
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
    screen: "day-one",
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
      await press(page, /^Role of .+: Player$/);
      await press(page, "Remove from campaign");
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
      await page.getByRole("button", { name: "Preview as" }).waitFor();
    },
  },
  {
    name: "preview-as",
    screen: "page",
    async open(page) {
      await press(page, "Page actions");
      await press(page, "Preview as");
      await page.getByRole("group", { name: "Preview as" }).getByRole("button", { name: /Viewer/ }).waitFor();
    },
  },
  {
    name: "leave-a-field",
    screen: "page",
    async open(page) {
      const cross = (await detailsOf(page)).getByRole("button", { name: /^Remove The Order .+ from Factions$/ });
      await cross.click();
      await cross.filter({ hasText: "Remove?" }).waitFor();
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
      await press(page, "Move…");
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
    name: "table-menu",
    screen: "page-plain",
    phoneOnly: true,
    async open(page) {
      await newLine(page);
      await press(page, "Table");
      await press(page, "More for this table");
      await page.getByRole("button", { name: "Delete table", exact: true }).waitFor();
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
  {
    name: "live-banner",
    screen: "page",
    async open(page) {
      await updatedBanner(page);
    },
  },
  {
    name: "reload-question",
    screen: "new-page",
    async open(page) {
      const banner = await updatedBanner(page);
      await page.getByLabel("Name").fill("Mira Vell");
      await banner.getByRole("button", { name: "Reload" }).click();
      await page.getByRole("dialog", { name: LIVE_WORDS.unsaved }).waitFor({ timeout: 15_000 });
    },
  },
];

/**
 * The live banner after a new version's `4005`, with **Reload**
 * (docs/design/m5-coediting.md, Appendix C). A stand-in for the server's
 * socket welcomes the next hello and closes it `4005`. The page leaves its
 * campaign within the app and comes back, so its next socket is the
 * stand-in's and the look it draws stays as it was.
 */
export async function updatedBanner(page: Page): Promise<Locator> {
  const back = new URL(page.url()).pathname;
  await page.routeWebSocket(/\/api\/campaigns\/[^/]+\/live$/, (ws) => {
    ws.onMessage((message) => {
      if ((JSON.parse(String(message)) as { t: string }).t !== "hello") return;
      ws.send(JSON.stringify({ t: "welcome", v: LIVE_VERSION, member: "00000000-0000-4000-8000-000000000000", name: "Ash", color: 2 }));
      ws.close({ code: CLOSE.version });
    });
  });
  await within(page, "/campaigns");
  await page.getByText("Lanterns of Vel").first().waitFor();
  await within(page, back);
  const banner = page.getByRole("status", { name: "Connection" });
  await banner.getByRole("button", { name: "Reload" }).waitFor();
  return banner;
}

/** Moves within the app, as a link does, so what the tab holds in memory stays. */
async function within(page: Page, to: string): Promise<void> {
  await page.evaluate((to) => {
    const w = globalThis as unknown as { history: { pushState(state: unknown, title: string, url: string): void }; dispatchEvent(e: unknown): boolean; PopStateEvent: new (type: string) => unknown };
    w.history.pushState(null, "", to);
    w.dispatchEvent(new w.PopStateEvent("popstate"));
  }, to);
}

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

/** Draws `look` as a choice in another tab of this browser does: that tab keeps it on the device, under the sign-in there now or the one `signedInAs` marks, and this page hears of it. */
export async function lookFromAnotherTab(page: Page, look: Look, signedInAs?: string): Promise<void> {
  await page.evaluate(({ next, as }) => {
    const w = globalThis as unknown as { localStorage: Storage; dispatchEvent(e: unknown): boolean; StorageEvent: new (type: string, init: object) => unknown };
    const { mark } = JSON.parse(w.localStorage.getItem("hoard.epoch") ?? "{}") as { mark?: string };
    const signIn = as ?? mark;
    const newValue = JSON.stringify(signIn === undefined ? next : { ...next, signIn, chosenAt: Date.now() });
    w.localStorage.setItem("hoard.look", newValue);
    w.dispatchEvent(new w.StorageEvent("storage", { key: "hoard.look", newValue }));
  }, { next: look, as: signedInAs });
  await settledLook(page);
}

/** Signs `context` in as the screen's account, or as nobody, from an address of its own, since the screens of a minute together pass one address's 120 requests. */
export async function screenAccount(context: BrowserContext, server: Server, w: LookWorld, screen: LookScreenshot): Promise<void> {
  await context.clearCookies();
  await context.setExtraHTTPHeaders({ "cf-connecting-ip": visitorIp() });
  await w.endProofs();
  const { dm, player } = w;
  if (screen.as !== "nobody") await useSession(context, server, { dm, player, linked: w.linked.account, bare: w.bare.account }[screen.as]);
}
