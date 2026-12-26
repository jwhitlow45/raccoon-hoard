import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { DEFAULT_LOOK, LOOK_SCALES, type Look } from "#shared/accounts.ts";
import { startOidcProvider } from "../server/fixtures/oidcProvider.ts";
import { clearLoopbackLimits, PASSWORD, signedUpAccount, signInCookie, useSession, type TestAccount } from "./accounts.ts";
import { askedOf } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, hurried, IN_WEBKIT, launchBrowser, openLine, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { buttonsPast, checkCrumbs, checkOverlaps, checkSideways, checkTargets, checkWords, doubleLetters } from "./layout.ts";
import { devicesCounted, LOOK_LAYERS, lookFromAnotherTab, lookScreens, lookWorld, newLine, post, PROVIDER_NAME, providerSettings, screenAccount, setLook, settledLook, showScreen, textWritable, updatedBanner, type LookWorld } from "./lookScreens.ts";

/**
 * The account's interface size and easy-read font in the browser
 * (docs/design/m6-players.md, section 5.12 and section 12's Look row):
 * every screen and what opens over it laid out at every size in both fonts,
 * the choice made on the Account page and kept, the device's copy before
 * the account answers and on the signed-out screens, the fallback of a
 * browser that cannot zoom, and the caret, a selection and the menus at the
 * cursor at 85% and at 130%.
 *
 * It runs in Chrome beside the other suites, and once more in WebKit, the
 * engine of Safari and of every iPhone browser, in CI's webkit job, which
 * names it with E2E_WEBKIT_PATH.
 */

/** `phone` for a finger's, which has touch and no mouse, however it is held. */
type Size = { width: number; height: number; phone: boolean; scales: readonly Look["scale"][] };
const SIZES: readonly Size[] = [
  { width: 320, height: 640, phone: true, scales: [85, 100, 130] },
  // At 115% this one lays out 313 px wide, just under the narrowest phone at its usual size.
  { width: 360, height: 740, phone: true, scales: [100, 115, 130] },
  { width: 390, height: 844, phone: true, scales: [85, 100, 130] },
  { width: 768, height: 1024, phone: false, scales: [100, 115, 130] },
  { width: 1280, height: 800, phone: false, scales: [100, 130] },
  // A phone held sideways, 300 px tall at 130%. Its index stands at the side, as a laptop's does.
  { width: 844, height: 390, phone: true, scales: [130] },
];
/** Below this the index opens from Menu (`layout.narrowBelow` in client/lib/theme.ts). */
const INDEX_AT_THE_SIDE = 640;
const PHONE = SIZES[2]!;
const LAPTOP = SIZES[4]!;
const LARGE: Look = { scale: 130, easyFont: false };
const LARGE_EASY: Look = { scale: 130, easyFont: true };

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let closeProvider: () => Promise<void>;
let db: pg.Pool;
let browser: Browser;
let world: LookWorld;
const consoles: ConsoleWatch[] = [];
/** The address of each request that a test here answers with a 400 in the server's place, which the browser logs once. */
const refusedHere: string[] = [];

before(async () => {
  const { provider, close } = await startOidcProvider();
  closeProvider = close;
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: providerSettings(provider) });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  world = await lookWorld(server, db, provider);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
  await closeProvider?.();
});

// For the requests a test makes itself, all of them from this one address.
beforeEach(clearLoopbackLimits);

/**
 * Makes an error of every size that the page changes while the browser
 * tells it of sizes, with who changed what. The browser says so by itself
 * only where a box around the one it told of changed, and only if
 * something watches that box just then, and it never names either. Runs in
 * the page before its own scripts.
 */
function hearSizes(): void {
  type El = { offsetWidth?: number; offsetHeight?: number; outerHTML: string };
  type Seen = ReadonlyArray<{ target: El }>;
  const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<El> }; ResizeObserver: new (run: (seen: Seen, self: unknown) => void) => object };
  const sizes = () => new Map(Array.from(w.document.querySelectorAll("*"), (el) => [el, `${el.offsetWidth} by ${el.offsetHeight}`]));
  const named = (el: El) => el.outerHTML.slice(0, el.outerHTML.indexOf(">") + 1);
  w.ResizeObserver = class extends w.ResizeObserver {
    constructor(run: (seen: Seen, self: unknown) => void) {
      super((seen, self) => {
        const before = sizes();
        run(seen, self);
        // Once what the callback left to be done at once is done too, such as a draw.
        queueMicrotask(() => {
          const changed = [...sizes()].find(([el, size]) => (before.get(el) ?? size) !== size);
          if (changed) console.error(`Told of the size of ${named(seen[0]!.target)}, the page changed ${named(changed[0])} from ${before.get(changed[0])} to ${changed[1]}`);
        });
      });
    }
  };
}

async function openContext(size: Pick<Size, "width" | "height" | "phone">): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  // A size that a page changes while the browser tells of sizes is an error of the page's own. Safari tells Playwright of it, and Chrome only the page.
  await context.addInitScript(() => {
    (globalThis as unknown as { addEventListener(type: string, heard: (e: { message?: string }) => void): void }).addEventListener("error", ({ message }) => {
      if (message?.startsWith("ResizeObserver loop")) console.error(message);
    });
  });
  await context.addInitScript(hearSizes);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  return { context, page };
}

/** What the page draws its app at, as CSS has it. */
function drawnLook(page: Page): Promise<{ zoom: string; scale: string; font: string }> {
  return page.evaluate(() => {
    const w = globalThis as unknown as { document: { getElementById(id: string): unknown; body: unknown }; getComputedStyle(el: unknown): { zoom: string; fontFamily: string; getPropertyValue(name: string): string } };
    const root = w.getComputedStyle(w.document.getElementById("root"));
    return { zoom: root.zoom, scale: root.getPropertyValue("--hoard-ui"), font: w.getComputedStyle(w.document.body).fontFamily.split(",")[0]!.replaceAll('"', "") };
  });
}

const INTER = "Inter";
const EASY = "Atkinson Hyperlegible Next";
const drawnAt = (percent: number, font: string) => ({ zoom: String(percent / 100), scale: percent === 100 ? "" : String(percent / 100), font });

async function storedLook(account: TestAccount): Promise<Look> {
  const { rows } = await db.query<Look>('select ui_scale as scale, easy_font as "easyFont" from users where email = $1', [account.email]);
  return rows[0]!;
}

/** What the device keeps of the look, with the times it came to be. */
function keptLook(page: Page): Promise<(Look & { chosenAt?: number; knownAt?: number }) | null> {
  return page.evaluate(() => JSON.parse((globalThis as unknown as { localStorage: Storage }).localStorage.getItem("hoard.look") ?? "null"));
}

/** What a screen's layout breaks. A link inside a page's text is as tall as its line, as WCAG 2.5.8 allows. */
async function layoutProblems(page: Page, size: Size, inText: string): Promise<string[]> {
  const targets = size.phone ? (await checkTargets(page)).filter((p) => !p.startsWith(`<a> "${inText}"`)) : [];
  return [...(await checkSideways(page)), ...(await checkCrumbs(page)), ...(await checkWords(page)), ...(await checkOverlaps(page)), ...targets];
}

describe("every screen at every interface size, in both fonts", () => {
  for (const size of SIZES) {
    test(`lays out at ${size.width} by ${size.height} px`, async () => {
      const { context, page } = await openContext(size);
      const problems: string[] = [];
      try {
        for (const screen of lookScreens(world)) {
          await screenAccount(context, server, world, screen);
          await showScreen(page, server, screen);
          for (const scale of size.scales) {
            for (const easyFont of [false, true]) {
              await lookFromAnotherTab(page, { scale, easyFont });
              assert.equal((await drawnLook(page)).zoom, String(scale / 100));
              // The index leaves the side under 640 px of the layout, which a larger size reaches in a wider window.
              if (screen.name === "home") assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), size.width / (scale / 100) < 640 ? 1 : 0, `Menu at ${scale}%`);
              for (const problem of await layoutProblems(page, size, "The Docks of Saltmere")) problems.push(`${screen.name} at ${scale}%${easyFont ? " in the easy-read font" : ""}: ${problem}`);
              if (scale === 130 && easyFont && (size.width === 320 || size.height === 390)) await shots.take(page, `look-${screen.name}-${size.width}-130`, { fullPage: size.phone });
            }
          }
          await lookFromAnotherTab(page, DEFAULT_LOOK);
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(problems, []);
    });
  }

  for (const size of SIZES.filter((s) => s.width === 320 || s.height === 390)) {
    test(`and so does what opens over them, at ${size.width} by ${size.height} px`, async () => {
      const problems: string[] = [];
      const screens = new Map(lookScreens(world).map((s) => [s.name, s]));
      for (const layer of LOOK_LAYERS.filter((l) => size.width / 1.3 < INDEX_AT_THE_SIDE || !l.phoneOnly)) {
        // A device of its own for each, so no text one of them typed waits in the next.
        const { context, page } = await openContext(size);
        try {
          const screen = screens.get(layer.screen)!;
          await screenAccount(context, server, world, screen);
          await showScreen(page, server, screen);
          await lookFromAnotherTab(page, LARGE_EASY);
          await layer.open(page);
          await settledLook(page);
          for (const problem of await layoutProblems(page, size, "The Docks of Saltmere")) problems.push(`${layer.name}: ${problem}`);
          await shots.take(page, `look-${layer.name}-${size.width}-130`, { fullPage: false });
        } finally {
          await context.close();
          // What it typed may have been saved by now.
          if (layer.screen === "page-plain") await plainAgain();
        }
      }
      assert.deepEqual(problems, []);
    });
  }
});

/**
 * What breaks badly where a page is named in `text`: a cover apart from the
 * name's first word, an icon apart from its last, words after either that a
 * line starts with a space, a line under the name that runs past its words,
 * and a line not as tall as the rest. `ran` says whether the name went over
 * a line's end from the line of the words before it.
 */
function nameBreaks(text: unknown): { wrong: string[]; ran: boolean } {
  type Rect = { left: number; right: number; top: number; bottom: number };
  type Node = { textContent: string; className: string; previousSibling: Node | null; nextSibling: Node | null; getBoundingClientRect(): Rect; getClientRects(): ArrayLike<Rect>; querySelector(s: string): Node | null; querySelectorAll(s: string): ArrayLike<Node>; closest(s: string): Node | null };
  type Range = { setStart(n: Node, i: number): void; setEnd(n: Node, i: number): void; getClientRects(): ArrayLike<Rect> };
  const w = globalThis as unknown as { document: { createRange(): Range; createTreeWalker(root: Node, what: number): { nextNode(): Node | null } }; getComputedStyle(el: Node): { lineHeight: string; getPropertyValue(name: string): string } };
  const root = text as Node;
  // Of the app and not of the browser, since WebKit doesn't say how far an element is zoomed (`currentCSSZoom`).
  const zoom = Number(w.getComputedStyle(root).getPropertyValue("--hoard-ui")) || 1;
  const wrong: string[] = [];
  let ran = false;
  const sameLine = (a: Rect, b: Rect) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.bottom - a.top, b.bottom - b.top) / 2;
  for (const line of Array.from(root.querySelectorAll("p"))) {
    const letters: { is: string; at: Rect; named: boolean }[] = [];
    const walker = w.document.createTreeWalker(line, 4);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const parent = (node as unknown as { parentElement: Node }).parentElement;
      if (parent.closest(".hoard-sr") !== null) continue;
      for (let i = 0; i < node.textContent.length; i++) {
        const range = w.document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const at = range.getClientRects()[0];
        if (at !== undefined) letters.push({ is: node.textContent[i]!, at, named: parent.closest(".hoard-mention-link, .hoard-page-link") !== null });
      }
    }
    const named = letters.filter((letter) => letter.named);
    const [first, last] = [named[0]!, named.at(-1)!];
    const before = letters[letters.indexOf(first) - 2]!;
    const after = letters[letters.indexOf(last) + 2]!;
    ran ||= sameLine(before.at, first.at) && !sameLine(first.at, last.at);
    const cover = line.querySelector(".hoard-mention-cover")?.getBoundingClientRect();
    if (cover !== undefined && !sameLine(cover, first.at)) wrong.push("the cover stands apart from the name");
    const icon = line.querySelector("svg")?.getBoundingClientRect();
    if (icon === undefined || !sameLine(icon, last.at)) wrong.push("the icon stands apart from the name");
    for (const part of Array.from(line.querySelector(".hoard-link-name")?.getClientRects() ?? [])) {
      const words = named.filter((letter) => letter.is !== " " && sameLine(letter.at, part)).map((letter) => letter.at.right);
      if (words.length > 0 && part.right - Math.max(...words) > 1) wrong.push("the line under the name runs past its words");
    }
    const edge = line.getBoundingClientRect();
    if (!sameLine(after.at, icon ?? last.at) && after.at.left - edge.left > 1) wrong.push(`a line starts with a space before "${after.is}"`);
    const lines = (edge.bottom - edge.top) / zoom / Number.parseFloat(w.getComputedStyle(line).lineHeight);
    if (Math.abs(lines - Math.round(lines)) > 0.03) wrong.push(`${lines.toFixed(2)} lines tall`);
  }
  return { wrong, ran };
}

/** Puts back the text of the page that tests write in, whose next line would else stand under theirs: a tap at the end of a "/" opens its menu again. */
async function plainAgain(): Promise<void> {
  await db.query("update pages set body = $2, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [world.plain, world.plainBody]);
}

/** Goes to the page's next control as Tab does, and says what is wrong with how it shows there. Null once it is back where it began, past the page's end and its start. */
async function nextStop(page: Page): Promise<{ at: string; wrong: string[] } | null> {
  await page.keyboard.press("Tab");
  return page.evaluate(() => {
    type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
    type El = { tagName: string; id: string; textContent: string; parentElement: El | null; labels?: ArrayLike<El> | null; isContentEditable: boolean; contains(other: El | null): boolean; closest(selector: string): El | null; getAttribute(name: string): string | null; getBoundingClientRect(): Box; currentCSSZoom?: number };
    const w = globalThis as unknown as { innerWidth: number; innerHeight: number; walked?: El[]; document: { activeElement: El | null; body: El; elementFromPoint(x: number, y: number): El | null }; getComputedStyle(el: El): { outlineStyle: string; outlineWidth: string; outlineOffset: string } };
    const el = w.document.activeElement;
    const walked = (w.walked ??= []);
    if (el === null || el === w.document.body) return walked.length === 0 ? null : { at: "the page's end", wrong: [] };
    if (walked.includes(el)) return null;
    walked.push(el);
    const words = (el.getAttribute("aria-label") ?? (el.labels?.[0] ?? el).textContent).trim().slice(0, 40);
    const at = `<${el.tagName.toLowerCase()}> "${words}"`;
    // The page's text shows a caret.
    if (el.isContentEditable) return { at, wrong: [] };
    const wrong: string[] = [];
    const { outlineStyle, outlineWidth, outlineOffset } = w.getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (words === "" && el.getAttribute("aria-labelledby") === null) wrong.push(`has no name for a screen reader: ${el.id}`);
    if (outlineStyle === "none" || parseFloat(outlineWidth) < 1.5) wrong.push("shows no ring");
    const past = (parseFloat(outlineWidth) + parseFloat(outlineOffset)) * (el.currentCSSZoom ?? 1);
    if (box.left - past < -0.5 || box.right + past > w.innerWidth + 0.5) wrong.push(`its ring is cut at the window's side: ${box.left - past} to ${box.right + past} of ${w.innerWidth}`);
    if (box.bottom <= 0 || box.top >= w.innerHeight) wrong.push(`it stands off the screen: ${box.top} to ${box.bottom} of ${w.innerHeight}`);
    else {
      const [x, y] = [(Math.max(0, box.left) + Math.min(w.innerWidth, box.right)) / 2, (Math.max(0, box.top) + Math.min(w.innerHeight, box.bottom)) / 2];
      const there = w.document.elementFromPoint(x, y);
      if (there === null || !(el.contains(there) || there.contains(el))) wrong.push(`something lies over it: <${there?.tagName.toLowerCase()}> "${there?.textContent.trim().slice(0, 40)}"`);
    }
    return { at, wrong };
  });
}

/** What Tab never came to, of all that can be pressed or filled in. A group of radios is one stop, as is a toolbar. */
const neverReached = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    type El = { tagName: string; textContent: string; type?: string; name?: string; disabled?: boolean; tabIndex: number; closest(selector: string): El | null; getAttribute(name: string): string | null; checkVisibility(options: object): boolean };
    const w = globalThis as unknown as { walked?: El[]; document: { querySelectorAll(selector: string): ArrayLike<El> } };
    const walked = w.walked ?? [];
    const groups = new Set(walked.filter((el) => el.type === "radio").map((el) => el.name));
    return Array.from(w.document.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [contenteditable="true"]'))
      .filter((el) => !walked.includes(el) && el.disabled !== true && el.checkVisibility({ visibilityProperty: true }))
      .filter((el) => !(el.type === "radio" && groups.has(el.name)) && el.closest('[role="radiogroup"], [role="toolbar"], [contenteditable="true"]') === null)
      .map((el) => `<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") ?? el.textContent).trim().slice(0, 40)}" is never reached`);
  });

describe("every screen by keyboard", { skip: IN_WEBKIT && "Safari's Tab goes to the fields alone unless its settings say otherwise" }, () => {
  for (const [size, scale] of [[LAPTOP, 100], [PHONE, 100], [SIZES[0]!, 130]] as const) {
    test(`Tab comes to each control, whose ring shows whole and under nothing, at ${size.width} by ${size.height} px and ${scale}%`, async () => {
      const { context, page } = await openContext(size);
      const problems: string[] = [];
      try {
        for (const screen of lookScreens(world).filter((s) => !s.name.startsWith("sso-"))) {
          // The walk goes through more screens in a minute than one address may ask for.
          await clearLoopbackLimits();
          await screenAccount(context, server, world, screen);
          await showScreen(page, server, screen);
          await lookFromAnotherTab(page, { scale, easyFont: false });
          let stops = 0;
          for (let stop = await nextStop(page); stop !== null; stop = await nextStop(page)) {
            for (const wrong of stop.wrong) problems.push(`${screen.name}: ${stop.at} ${wrong}`);
            assert.ok(++stops < 400, `${screen.name} ends`);
          }
          for (const missed of await neverReached(page)) problems.push(`${screen.name}: ${missed}`);
          await lookFromAnotherTab(page, DEFAULT_LOOK);
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(problems, []);
    });
  }
});

/** The Look card's parts. */
const look = (page: Page) => page.getByRole("region", { name: "Look", exact: true });
const sizeOf = (page: Page, percent: number): Locator => look(page).getByRole("radio", { name: `${percent}%`, exact: true });
const easyFont = (page: Page): Locator => look(page).getByRole("switch", { name: "Easy-read font", exact: true });

async function accountPage(page: Page, account: TestAccount): Promise<void> {
  await useSession(page.context(), server, account);
  await page.goto(`${server.origin}/account`);
  await look(page).waitFor();
  await devicesCounted(page);
  await settledLook(page);
}

describe("the account's look", () => {
  test("a size and the font chosen on the Account page draw at once, where the finger is, and every device of the account draws them", async () => {
    const account = await signedUpAccount(server);
    const { context, page } = await openContext(PHONE);
    const sent: unknown[] = [];
    page.on("request", (r) => void (r.url().endsWith("/api/account/look") && sent.push(r.postDataJSON())));
    try {
      await accountPage(page, account);
      assert.deepEqual(await look(page).getByRole("radio").evaluateAll((all) => all.map((r) => [r.textContent, r.getAttribute("aria-checked")])), LOOK_SCALES.map((s) => [`${s}%`, String(s === 100)]));
      await sizeOf(page, 130).scrollIntoViewIfNeeded();
      const before = await sizeOf(page, 130).boundingBox();
      await sizeOf(page, 130).tap();
      assert.deepEqual(await drawnLook(page), drawnAt(130, INTER));
      const now = await sizeOf(page, 130).boundingBox();
      assert.ok(before && now && Math.abs(now.y - before.y) <= 1, `the size tapped stays where it was: ${before?.y} to ${now?.y}`);
      await waitFor("the size kept", async () => (await storedLook(account)).scale === 130);
      await sizeOf(page, 130).tap();
      await easyFont(page).tap();
      assert.deepEqual(await drawnLook(page), drawnAt(130, EASY));
      await waitFor("the font kept", async () => (await storedLook(account)).easyFont);
      assert.deepEqual(sent, [{ scale: 130, easyFont: false }, LARGE_EASY], "a tap on the size that stands sends nothing");
      await settledLook(page);
      await shots.take(page, "look-card-390-130");
      assert.deepEqual(await layoutProblems(page, PHONE, ""), []);
      assert.equal(await look(page).getByRole("button").count(), 0, "a choice that is saved says nothing");

      const other = await openContext(LAPTOP);
      try {
        await accountPage(other.page, account);
        assert.deepEqual(await drawnLook(other.page), drawnAt(130, EASY));
        await shots.take(other.page, "look-card-1280-130");
        // The keyboard's own way through a radio group.
        await sizeOf(other.page, 130).focus();
        await other.page.keyboard.press("ArrowLeft");
        assert.deepEqual(await drawnLook(other.page), drawnAt(115, EASY));
        const ring = await sizeOf(other.page, 115).evaluate((el) => {
          const w = globalThis as unknown as { document: { activeElement: unknown }; getComputedStyle(el: unknown): { outlineStyle: string; outlineWidth: string; outlineOffset: string } };
          const { outlineStyle, outlineWidth, outlineOffset } = w.getComputedStyle(el);
          return { focused: w.document.activeElement === el, drawn: outlineStyle === "solid" && parseFloat(outlineWidth) >= 1.5, inside: parseFloat(outlineOffset) <= -3 };
        });
        assert.deepEqual(ring, { focused: true, drawn: true, inside: true }, "the focus shows, apart from the pick's own ring");
        await waitFor("the next size kept", async () => (await storedLook(account)).scale === 115);
        await easyFont(other.page).press("Space");
        await waitFor("the font off", async () => !(await storedLook(account)).easyFont);
        await sizeOf(other.page, 100).click();
        await waitFor("the usual size kept", async () => (await storedLook(account)).scale === 100);
        assert.deepEqual(await drawnLook(other.page), drawnAt(100, INTER));
        await waitFor("the usual look kept as the account's, like any other", async () => {
          const kept = await keptLook(other.page);
          return kept?.scale === 100 && !kept.easyFont && kept.knownAt !== undefined;
        });
      } finally {
        await other.context.close();
      }
    } finally {
      await context.close();
    }
  });

  test("the device's copy draws before the account answers, and on the signed-out screens after a sign-out", async () => {
    const account = await signedUpAccount(server);
    await setLook(server, account, LARGE_EASY);
    const { context, page } = await openContext(PHONE);
    try {
      await accountPage(page, account);
      const kept = await keptLook(page);
      assert.deepEqual({ scale: kept?.scale, easyFont: kept?.easyFont }, LARGE_EASY);
      let answer = (): void => undefined;
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route("**/api/account", async (route) => {
        await held;
        await route.continue();
      });
      await page.goto(`${server.origin}/account`, { waitUntil: "commit" });
      await waitFor("the look before the answer", async () => (await drawnLook(page).catch(() => null))?.zoom === "1.3");
      assert.equal((await drawnLook(page)).font, EASY);
      assert.equal(await look(page).count(), 0, "the account has not answered yet");
      answer();
      await look(page).waitFor();
      await page.unroute("**/api/account");

      await page.getByRole("button", { name: /^Account: / }).tap();
      await page.getByRole("button", { name: "Sign out", exact: true }).first().tap();
      await page.getByRole("heading", { level: 1, name: "Sign in" }).waitFor();
      assert.deepEqual(await drawnLook(page), drawnAt(130, EASY));
      await page.reload();
      await page.getByRole("heading", { level: 1, name: "Sign in" }).waitFor();
      assert.deepEqual(await drawnLook(page), drawnAt(130, EASY));
      await settledLook(page);
      await shots.take(page, "look-sign-in-390-130");

      // Another account signs in here, and its own look takes over.
      const plain = await signedUpAccount(server);
      await page.getByLabel("Email").fill(plain.email);
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: "Sign in", exact: true }).tap();
      await page.getByRole("button", { name: /^Account: / }).waitFor();
      assert.deepEqual(await drawnLook(page), drawnAt(100, INTER));
      assert.equal(await keptLook(page), null);
    } finally {
      await context.close();
    }
  });

  test("a choice that cannot be saved stays on the device and says so, until Try again saves it", async () => {
    const account = await signedUpAccount(server);
    const { context, page } = await openContext(PHONE);
    try {
      await accountPage(page, account);
      await context.setOffline(true);
      await sizeOf(page, 115).tap();
      await look(page).getByText("Not saved to your account.", { exact: true }).waitFor();
      assert.deepEqual(await drawnLook(page), drawnAt(115, INTER));
      assert.deepEqual(await storedLook(account), DEFAULT_LOOK);
      await shots.take(page, "look-not-saved-390-115");
      assert.deepEqual(await layoutProblems(page, PHONE, ""), []);
      await context.setOffline(false);

      const again = look(page).getByRole("button", { name: "Try again", exact: true });
      const focused = (part: Locator) => part.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement);
      let tries = 0;
      let answer = (): void => undefined;
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route("**/api/account/look", async (route) => {
        tries++;
        await held;
        await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' });
      });
      await sizeOf(page, 115).tap();
      assert.deepEqual([tries, await again.getAttribute("aria-busy")], [0, null], "the size that stands is no way to try again");
      await again.focus();
      // Its words are measured in 64ths of a pixel, which a new layout rounds anew.
      const place = async () => Object.values((await again.boundingBox())!).map((px) => Math.round(px * 10) / 10);
      const before = await place();
      await again.press("Enter");
      await waitFor("the try under way", async () => (await again.getAttribute("aria-busy")) === "true");
      assert.equal(await look(page).getByText("Not saved to your account.", { exact: true }).count(), 0, "a failure is said again only once there is another");
      assert.deepEqual(await place(), before, "the words' room stays, and so does the button");
      await again.locator("[data-hoard-spinner]").waitFor();
      await again.press("Enter");
      answer();
      await look(page).getByText("Not saved to your account.", { exact: true }).waitFor();
      assert.equal(tries, 1, "a try takes no second tap");
      assert.equal(await focused(again), true, "the button stays, and so does the focus");
      await page.unroute("**/api/account/look");

      await again.press("Enter");
      const saved = look(page).getByText("Saved to your account.", { exact: true });
      await saved.waitFor();
      assert.deepEqual(await storedLook(account), { scale: 115, easyFont: false });
      assert.equal(await focused(saved), true, "the words that took the button's place have the focus");
      await page.getByRole("button", { name: /^Account: / }).tap();
      await page.getByRole("link", { name: "Your campaigns", exact: true }).tap();
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      await page.goBack();
      await look(page).waitFor();
      assert.equal(await saved.count(), 0, "and they are gone with the page");
    } finally {
      await context.close();
    }
  });

  test("a choice that cannot be saved outlasts another tab that opens, which draws it once it is saved, and gives way to a choice made there", async () => {
    const account = await signedUpAccount(server);
    const { context, page } = await openContext(LAPTOP);
    try {
      const refuse = () => page.route("**/api/account/look", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"internal"}' }));
      const notSaved = look(page).getByText("Not saved to your account.", { exact: true });
      await accountPage(page, account);
      await refuse();
      await sizeOf(page, 130).click();
      await notSaved.waitFor();
      const other = await context.newPage();
      await other.goto(`${server.origin}/campaigns`);
      await other.getByRole("heading", { level: 1 }).waitFor();
      assert.deepEqual(await drawnLook(other), drawnAt(100, INTER), "the other tab draws what the account has");
      assert.deepEqual(await drawnLook(page), drawnAt(130, INTER));
      assert.equal(await notSaved.count(), 1);

      await page.unroute("**/api/account/look");
      await look(page).getByRole("button", { name: "Try again", exact: true }).click();
      await waitFor("the other tab's look", async () => (await drawnLook(other)).zoom === "1.3");
      assert.deepEqual(await storedLook(account), LARGE);

      await refuse();
      await sizeOf(page, 115).click();
      await notSaved.waitFor();
      await other.goto(`${server.origin}/account`);
      await look(other).waitFor();
      await sizeOf(other, 85).click();
      await waitFor("the choice made there", async () => (await storedLook(account)).scale === 85);
      assert.deepEqual(await drawnLook(page), drawnAt(85, INTER));
      assert.equal(await notSaved.count(), 0);
    } finally {
      await context.close();
    }
  });

  test("a tab left open on the Account page changes neither the look nor the name of the account that signed in since, and stops", async () => {
    const before = await signedUpAccount(server);
    const { context, page } = await openContext(PHONE);
    try {
      const stopped = page.getByText("Another sign-in took over this device, so this page stopped. Reload to carry on.", { exact: true });
      for (const change of [
        () => sizeOf(page, 130).tap(),
        async () => {
          await openLine(page.getByRole("region", { name: "Display name", exact: true }));
          await page.getByRole("textbox", { name: "New name", exact: true }).fill("Someone else");
          await page.getByRole("region", { name: "Display name", exact: true }).getByRole("button", { name: "Save", exact: true }).tap();
        },
      ]) {
        const since = await signedUpAccount(server, { displayName: "Since" });
        await accountPage(page, before);
        await lookFromAnotherTab(page, LARGE_EASY, "another sign-in");
        assert.deepEqual(await drawnLook(page), drawnAt(100, INTER), "nor does it draw what was chosen under another one");
        // The cookie changes under the tab, which hears nothing of it, as one that sleeps doesn't.
        await useSession(context, server, since);
        await change();
        await stopped.waitFor();
        assert.equal(await look(page).count(), 0, "nothing of the account before stays to be changed");
        assert.deepEqual(await storedLook(since), DEFAULT_LOOK);
        assert.deepEqual((await db.query("select display_name from users where email = $1", [since.email])).rows, [{ display_name: "Since" }]);
        await page.getByRole("button", { name: "Reload", exact: true }).tap();
        await look(page).waitFor();
        await page.getByRole("region", { name: "Display name", exact: true }).getByRole("heading").getByText("Since", { exact: true }).waitFor();
      }
    } finally {
      await context.close();
    }
  });

  test("a browser whose rectangles leave the zoom out draws at 100%, says why, and keeps the account's choice", async () => {
    const account = await signedUpAccount(server);
    await setLook(server, account, LARGE);
    const { context, page } = await openContext(PHONE);
    try {
      // As WebKit answered before Safari 26.4: a rectangle in the zoomed element's own pixels.
      await context.addInitScript(() => {
        type Zoomed = { parentElement: Zoomed | null };
        const w = globalThis as unknown as { Element: { prototype: { getBoundingClientRect(this: Zoomed): { width: number; height: number } } }; getComputedStyle(el: Zoomed): { zoom: string }; DOMRect: new (x: number, y: number, width: number, height: number) => { width: number; height: number } };
        const real = w.Element.prototype.getBoundingClientRect;
        w.Element.prototype.getBoundingClientRect = function (this: Zoomed) {
          const box = real.call(this);
          let zoom = 1;
          for (let el: Zoomed | null = this; el !== null; el = el.parentElement) zoom *= Number(w.getComputedStyle(el).zoom) || 1;
          return zoom === 1 ? box : new w.DOMRect(0, 0, box.width / zoom, box.height / zoom);
        };
      });
      await accountPage(page, account);
      assert.deepEqual(await drawnLook(page), drawnAt(100, INTER));
      await look(page).getByText("This browser can't change the interface size. Update your browser, or iOS on an iPhone, to use it.", { exact: true }).waitFor();
      for (const percent of LOOK_SCALES) assert.equal(await sizeOf(page, percent).getAttribute("aria-disabled"), "true", `${percent}%`);
      assert.equal(await sizeOf(page, 130).isChecked(), true, "the account's choice shows");
      await sizeOf(page, 85).tap({ force: true });
      assert.equal(await sizeOf(page, 130).isChecked(), true);
      await shots.take(page, "look-cannot-zoom-390");
      // The font needs no zoom, and the choice sent with it is the account's own size.
      await easyFont(page).tap();
      assert.deepEqual(await drawnLook(page), drawnAt(100, EASY));
      await waitFor("the font kept", async () => (await storedLook(account)).easyFont);
      assert.deepEqual(await storedLook(account), LARGE_EASY);
    } finally {
      await context.close();
    }
  });

  test("at 85% a field keeps 16 px on the screen where a finger may tap, and elsewhere draws as small as the words around it", async () => {
    const account = await signedUpAccount(server);
    await setLook(server, account, { scale: 85, easyFont: false });
    for (const [size, least, most] of [
      [PHONE, 16, 16.2],
      [LAPTOP, 13.5, 13.7],
    ] as const) {
      const { context, page } = await openContext(size);
      try {
        await accountPage(page, account);
        assert.equal((await drawnLook(page)).zoom, "0.85");
        await openLine(page.getByRole("region", { name: "Display name", exact: true }));
        const letters = await page.getByRole("textbox", { name: "New name", exact: true }).evaluate((el) => parseFloat((globalThis as unknown as { getComputedStyle(el: unknown): { fontSize: string } }).getComputedStyle(el).fontSize));
        assert.ok(letters * 0.85 >= least && letters * 0.85 <= most, `${letters} px drawn at 85% in a window ${size.width} px wide`);
      } finally {
        await context.close();
      }
    }
  });

  test("a page's headings stay as much larger than its text where 85% leaves the text at 16 px", async () => {
    const { context, page } = await openContext(PHONE);
    try {
      const written = lookScreens(world).find((s) => s.name === "page")!;
      await screenAccount(context, server, world, written);
      await showScreen(page, server, written);
      await lookFromAnotherTab(page, { scale: 85, easyFont: false });
      const letters = (of: string) => page.locator(`.hoard-editor ${of}`).first().evaluate((el) => parseFloat((globalThis as unknown as { getComputedStyle(el: unknown): { fontSize: string } }).getComputedStyle(el).fontSize));
      const [heading, text] = [await letters("h2"), await letters("p")];
      assert.ok(text * 0.85 >= 16 && text * 0.85 <= 16.2, `the text draws at ${text * 0.85} px`);
      assert.ok(Math.abs(heading / text - 22 / 17) < 0.01, `${heading} px over ${text} px`);
    } finally {
      await context.close();
    }
  });

  test("the pick shows in forced colors, which keep edges and drop every ground and shadow", async () => {
    const account = await signedUpAccount(server);
    await setLook(server, account, { scale: 115, easyFont: true });
    const { context, page } = await openContext(LAPTOP);
    try {
      await page.emulateMedia({ forcedColors: "active" });
      await accountPage(page, account);
      const drawn = (percent: number) =>
        sizeOf(page, percent).evaluate((el) => {
          const w = globalThis as unknown as { getComputedStyle(el: unknown): Record<string, string> };
          const s = w.getComputedStyle(el);
          return [s.borderTopColor, s.boxShadow];
        });
      assert.notDeepEqual(await drawn(115), await drawn(100));
      assert.deepEqual(await drawn(130), await drawn(100));
      await shots.take(page, "look-forced-colors-1280");
    } finally {
      await context.close();
    }
  });

  test("the easy-read font's files are fetched only once something is drawn in them, and counts keep the monospace", async () => {
    const { context, page } = await openContext(LAPTOP);
    const fetched: string[] = [];
    page.on("request", (req) => {
      const file = /\/fonts\/(.+)-[0-9a-f]{8}\.woff2$/.exec(new URL(req.url()).pathname)?.[1];
      if (file) fetched.push(file);
    });
    try {
      const screens = new Map(lookScreens(world).map((s) => [s.name, s]));
      await screenAccount(context, server, world, screens.get("page")!);
      for (const name of ["campaigns", "home", "page"]) await showScreen(page, server, screens.get(name)!);
      assert.deepEqual(fetched.filter((f) => f.startsWith("Atkinson")), []);
      await lookFromAnotherTab(page, { scale: 100, easyFont: true });
      await waitFor("the font", () => fetched.includes("AtkinsonHyperlegibleNext"));
      const families = await page.evaluate(() => {
        type El = { textContent: string };
        const w = globalThis as unknown as { document: { querySelector(s: string): El | null; querySelectorAll(s: string): ArrayLike<El> }; getComputedStyle(el: El): { fontFamily: string } };
        const of = (el: El | null | undefined) => w.getComputedStyle(el!).fontFamily;
        const count = Array.from(w.document.querySelectorAll('nav[aria-label="Campaign"] a span')).find((el) => /^\d+\s?pages?$/.test(el.textContent));
        return { title: of(w.document.querySelector("article textarea")), text: of(w.document.querySelector(".hoard-editor")), button: of(w.document.querySelector("article button")), count: of(count) };
      });
      for (const part of ["title", "text", "button"] as const) assert.match(families[part], /^"?Atkinson Hyperlegible Next"?, Inter,/, part);
      assert.match(families.count, /mono/i);
      assert.doesNotMatch(families.count, /Atkinson/);
    } finally {
      await context.close();
    }
  });
});

/** The middle of the character at `index` of the paragraph that starts with `starts`, on the screen, and the line's height there. */
function characterAt(page: Page, starts: string, index: number): Promise<{ x: number; y: number; left: number; bottom: number }> {
  return page.evaluate(
    ([words, at]) => {
      type Rect = { left: number; top: number; width: number; height: number; bottom: number };
      type Node = { textContent: string; firstChild: Node };
      const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<Node>; createRange(): { setStart(n: Node, i: number): void; setEnd(n: Node, i: number): void; getBoundingClientRect(): Rect } } };
      const text = Array.from(w.document.querySelectorAll(".hoard-editor p")).find((p) => p.textContent.startsWith(words))!.firstChild;
      const range = w.document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      const box = range.getBoundingClientRect();
      return { x: box.left + box.width * 0.2, y: box.top + box.height / 2, left: box.left, bottom: box.bottom };
    },
    [starts, index] as const,
  );
}

/** What is selected in the page's text, with where in its paragraph the selection starts. */
function selected(page: Page): Promise<{ text: string; at: number }> {
  return page.evaluate(() => {
    const s = (globalThis as unknown as { getSelection(): { toString(): string; anchorOffset: number; focusOffset: number } }).getSelection();
    return { text: s.toString(), at: Math.min(s.anchorOffset, s.focusOffset) };
  });
}

describe("the caret, a selection and the menus at the cursor", () => {
  for (const scale of [85, 130] as const) {
    test(`a link's preview and the picker of who sees the page stand by what opened them, at ${scale}%`, async () => {
      // At 130% wide enough for the picker to hang from its box, which takes a layout of 1,024 px, and tall enough to leave it there.
      const window = { width: 1440, height: 1300, phone: false };
      const { context, page } = await openContext(window);
      const by = async (what: string, opener: Locator, opened: Locator, gap: number) => {
        await opened.waitFor();
        await settledLook(page);
        const [from, to] = [await opener.boundingBox(), await opened.boundingBox()];
        assert.ok(from && to, what);
        assert.ok(Math.abs(to.x - from.x) <= 2, `${what} starts where its opener does: ${to.x} beside ${from.x}`);
        const apart = Math.max(to.y - (from.y + from.height), from.y - (to.y + to.height));
        assert.ok(Math.abs(apart - gap * (scale / 100)) <= 2, `${what} stands ${apart} px from its opener`);
        assert.ok(to.x + to.width <= window.width && to.y >= 0 && to.y + to.height <= window.height, `${what} lies in the window: ${JSON.stringify(to)}`);
      };
      try {
        const written = lookScreens(world).find((s) => s.name === "page")!;
        await screenAccount(context, server, world, written);
        await showScreen(page, server, written);
        await lookFromAnotherTab(page, { scale, easyFont: false });
        assert.equal((await drawnLook(page)).zoom, String(scale / 100), "this browser takes a size");
        const link = page.locator(".hoard-editor a[data-hoard-page]").first();
        await link.scrollIntoViewIfNeeded();
        await link.hover();
        const preview = page.getByRole("tooltip").filter({ hasText: "The Docks of Saltmere" });
        await by("the preview", link, preview, 8);
        const icon = await preview.locator("svg").first().boundingBox();
        assert.ok(icon && Math.abs(icon.width - 16 * (scale / 100)) <= 0.1, `the type's icon is as large as in a list, where its line still shows: ${icon?.width} px`);
        await page.mouse.move(0, 0);
        await page.evaluate(() => (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0));
        const box = page.getByRole("button", { name: /^Who sees this page: / }).first();
        await box.click();
        await by("the picker", box, page.getByRole("dialog", { name: /^Who sees / }), 8);
      } finally {
        await context.close();
      }
    });

    test(`stand where the text is, at ${scale}%`, async () => {
      const { context, page } = await openContext(LAPTOP);
      try {
        const plain = lookScreens(world).find((s) => s.name === "page-plain")!;
        await screenAccount(context, server, world, plain);
        await showScreen(page, server, plain);
        await lookFromAnotherTab(page, { scale, easyFont: false });
        assert.equal((await drawnLook(page)).zoom, String(scale / 100), "this browser takes a size");
        await page.getByRole("toolbar", { name: "Formatting" }).waitFor();

        // A name open on the keyboard's focus, which no pointer leaves, closes when another tab changes the look and so moves its button.
        await page.keyboard.press("Tab");
        const bold = page.getByRole("button", { name: "Bold", exact: true });
        const tip = page.getByRole("tooltip");
        await bold.focus();
        await tip.waitFor();
        await lookFromAnotherTab(page, { scale: scale === 85 ? 100 : 115, easyFont: false });
        await waitFor("the name to close", async () => (await tip.count()) === 0);
        await lookFromAnotherTab(page, { scale, easyFont: false });

        // Far from the page's corner, where a scale left out would be many characters and lines off.
        const starts = "Line 7. ";
        await page.locator(".hoard-editor p").filter({ hasText: starts }).scrollIntoViewIfNeeded();
        const from = await characterAt(page, starts, 40);
        await page.mouse.click(from.x, from.y);
        await waitFor("the caret", async () => (await selected(page)).at === 40);
        const to = await characterAt(page, starts, 52);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move((from.x + to.x) / 2, to.y, { steps: 4 });
        await page.mouse.move(to.x, to.y, { steps: 4 });
        await page.mouse.up();
        const words = await page.evaluate((s) => Array.from((globalThis as unknown as { document: { querySelectorAll(q: string): ArrayLike<{ textContent: string }> } }).document.querySelectorAll(".hoard-editor p")).find((p) => p.textContent.startsWith(s))!.textContent.slice(40, 52), starts);
        await waitFor("the selection", async () => (await selected(page)).text === words);

        // The name of a bar's button, above or under it and in the middle of it.
        await bold.hover();
        await tip.waitFor();
        const [button, name] = [await bold.boundingBox(), await tip.boundingBox()];
        assert.ok(button && name);
        assert.ok(Math.abs(button.x + button.width / 2 - (name.x + name.width / 2)) <= 2, `the name is centered on its button: ${JSON.stringify([button, name])}`);
        const apart = Math.max(name.y - (button.y + button.height), button.y - (name.y + name.height));
        assert.ok(apart >= 0 && apart <= 16 * (scale / 100), `the name stands beside its button: ${apart} px`);
        await page.mouse.move(0, 0);

        // The menu of blocks, on the line under the slash that opened it, or on the one over it.
        await page.mouse.click(from.x, from.y);
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
        await page.keyboard.press("ArrowUp");
        await page.keyboard.type("/");
        const menu = page.getByRole("listbox", { name: "Blocks" });
        await menu.waitFor();
        await settledLook(page);
        const slash = await characterAt(page, "/", 0);
        const list = await menu.boundingBox();
        assert.ok(list);
        assert.ok(Math.abs(list.x - slash.left) <= 24, `the menu starts at the cursor: ${list.x} beside ${slash.left}`);
        const under = Math.max(list.y - slash.bottom, 2 * slash.y - slash.bottom - (list.y + list.height));
        assert.ok(under >= -1 && under <= 24, `the menu stands by its line: ${under} px`);
        assert.ok(list.x >= 0 && list.y >= 0 && list.x + list.width <= LAPTOP.width && list.y + list.height <= LAPTOP.height, `the menu lies in the window: ${JSON.stringify(list)}`);
        await shots.take(page, `look-blocks-1280-${scale}`, { fullPage: false });
        const option = menu.getByRole("option", { name: "Heading 2" });
        await option.click();
        await page.locator(".hoard-editor h2").waitFor();
        await sleep(50);
      } finally {
        await context.close();
        await plainAgain();
      }
    });
  }
});

describe("the controls at every interface size", () => {
  const box = async (part: Locator) => (await part.boundingBox())!;
  /** Opens one of the screens as its account sees it, drawn at `scale`. */
  const opened = async (page: Page, name: string, scale: Look["scale"]) => {
    const screen = lookScreens(world).find((s) => s.name === name)!;
    await screenAccount(page.context(), server, world, screen);
    await showScreen(page, server, screen);
    await lookFromAnotherTab(page, { scale, easyFont: false });
  };

  test("a form ends the same way at each size: its button fills a narrow column, and in a wide one is as wide as its word at the left", async () => {
    const { context, page } = await openContext(LAPTOP);
    const ends: Record<string, string[]> = {};
    try {
      for (const [name, label, act] of [["sign-in", "Password", "Sign in"], ["account-open", "New name", "Save"]] as const) {
        await opened(page, name, 100);
        for (const scale of LOOK_SCALES) {
          await lookFromAnotherTab(page, { scale, easyFont: false });
          const [field, button] = [await box(page.getByLabel(label, { exact: true }).last()), await box(page.getByRole("button", { name: act, exact: true }))];
          (ends[name] ??= []).push(Math.abs(button.x - field.x) > 1 ? "not at the left" : Math.abs(button.width - field.width) <= 1 ? "fills" : button.width < field.width / 2 ? "its own width" : "between");
        }
      }
    } finally {
      await context.close();
    }
    assert.deepEqual(ends, { "sign-in": LOOK_SCALES.map(() => "fills"), "account-open": LOOK_SCALES.map(() => "its own width") });
  });

  test("a sheet that a tap opens draws no focus ring, and one that a key opens does", async () => {
    const { context, page } = await openContext(PHONE);
    try {
      await opened(page, "people", 100);
      const [menu, index] = [page.getByRole("button", { name: "Menu", exact: true }), page.getByRole("dialog", { name: "Index" })];
      const ring = () =>
        index.evaluate((dialog) => {
          const w = globalThis as unknown as { getComputedStyle(el: unknown): { outlineStyle: string }; document: { activeElement: unknown } };
          const at = w.document.activeElement;
          return (dialog as unknown as { contains(el: unknown): boolean }).contains(at) ? w.getComputedStyle(at).outlineStyle : "the focus is not in the sheet";
        });
      await menu.tap();
      await index.waitFor();
      assert.equal(await ring(), "none");
      await page.keyboard.press("Escape");
      await index.waitFor({ state: "hidden" });
      await sleep(600);
      await menu.focus();
      await page.keyboard.press("Enter");
      await index.waitFor();
      assert.equal(await ring(), "solid");
    } finally {
      await context.close();
    }
  });

  test("in the audience picker an arrow key moves the pick and the focus ring with it, and a tap draws none", async () => {
    const { context, page } = await openContext(LAPTOP);
    try {
      await opened(page, "page", 100);
      await page.getByRole("button", { name: /^Who sees this page: / }).first().click();
      const picker = page.getByRole("dialog", { name: "Who sees this page", exact: true });
      const picks = picker.getByRole("radio");
      const ring = () => picks.evaluateAll((all) => (all as unknown as Array<{ checked: boolean; ownerDocument: { defaultView: { getComputedStyle(el: unknown): { outlineStyle: string } } } }>).map((radio) => `${radio.checked ? "picked" : "not"} ${radio.ownerDocument.defaultView.getComputedStyle(radio).outlineStyle}`));
      await picks.first().waitFor();
      assert.deepEqual((await ring()).filter((r) => r.endsWith("solid")), [], "nor does the tap that opened it");
      await picks.first().check();
      assert.deepEqual((await ring()).filter((r) => r.endsWith("solid")), []);
      await picks.first().focus();
      await page.keyboard.press("ArrowDown");
      assert.deepEqual(await ring(), ["not none", "picked solid", "not none"]);
      await page.keyboard.press("ArrowDown");
      assert.deepEqual(await ring(), ["not none", "not none", "picked solid"]);
    } finally {
      await context.close();
    }
  });

  test("the cards of Account and of a campaign's Settings stand 16 px apart, the one that deletes too", async () => {
    const { context, page } = await openContext(LAPTOP);
    const apart: Record<string, number[]> = {};
    try {
      for (const [name, last] of [["account", "Delete account"], ["settings", "Delete campaign"]] as const) {
        await opened(page, name, 100);
        apart[name] = await page.getByRole("region", { name: last, exact: true }).evaluate((el) => {
          type Box = { getBoundingClientRect(): { top: number; bottom: number } };
          // The first child is the page's title, and each after it a card.
          const cards = [...(el as unknown as { parentElement: { children: Iterable<Box> } }).parentElement.children].slice(1).map((card) => card.getBoundingClientRect());
          return cards.slice(1).map((card, i) => Math.round((card.top - cards[i]!.bottom) * 100) / 100);
        });
      }
    } finally {
      await context.close();
    }
    assert.deepEqual(apart, { account: [16, 16], settings: [16, 16, 16] });
  });

  for (const [width, tall, scale] of [[390, 640, 85], [390, 640, 130], [1440, 900, 100]] as const) {
    test(`a step that opens at the window's edge comes up until it shows with 16 px under it, or its nearest control stands 4 px from the finger, at ${width} px and ${scale}%`, async () => {
      const phone = width === 390;
      const { context, page } = await openContext({ width, height: tall, phone });
      try {
        await opened(page, "settings", scale);
        const ask = page.getByRole("button", { name: "Delete campaign", exact: true }).first();
        const low = tall - 4;
        const { y, height } = await box(ask);
        await page.evaluate((by) => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, by), y + height - low);
        const at = await box(ask);
        // All of Settings fits the wide window, so there the button stands where the page ends.
        assert.ok(phone ? Math.abs(at.y + at.height - low) < 1 : at.y + at.height < low, `the button stands at the window's edge, or above it: ${JSON.stringify(at)}`);
        await (phone ? ask.tap() : ask.click());
        const step = page.getByRole("group", { name: /^Delete / });
        await step.getByRole("button", { name: "Cancel", exact: true }).waitFor();
        const now = await box(step);
        const under = (tall - (now.y + now.height)) / (scale / 100);
        const beside = (await Promise.all((await step.locator("button, input, label").all()).map(box))).filter((b) => b.x < at.x + at.width && b.x + b.width > at.x);
        const away = Math.min(...beside.map((b) => Math.max(b.y - (at.y + at.height), at.y - (b.y + b.height)) / (scale / 100)));
        const seen = JSON.stringify({ under, away, step: now, finger: at });
        assert.ok(now.y >= 0 && now.y < at.y, `the step came up: ${seen}`);
        // Safari scrolls by whole pixels, so there it can stand up to one further away.
        const rounds = (page.context().browser()!.browserType().name() === "webkit" ? 1 : 0) / (scale / 100);
        assert.ok(away > 3.6 && (away < 4.4 + rounds || Math.abs(under - 16) < 0.6), seen);
        // What the page lacked to scroll stands after its last card. The step's own holds none, since nothing to press follows it (WORDS-FABLE-20).
        const room = await step.evaluate((el) => {
          const w = globalThis as unknown as { getComputedStyle(e: unknown): { marginBottom: string; paddingBottom: string } };
          return { step: w.getComputedStyle(el).marginBottom, page: w.getComputedStyle((el as unknown as { closest(s: string): unknown }).closest("main")).paddingBottom };
        });
        assert.equal(room.step, "0px", `${JSON.stringify(room)} under the step and the page: ${seen}`);
        if (!phone) assert.notEqual(room.page, "0px", `Settings ends with it, so its page has too little to scroll: ${seen}`);
      } finally {
        await context.close();
      }
    });

    test(`a phone's bar stands on the window's edge, no higher than the window, and the line that is written stays over it, at ${scale}%`, async () => {
      // What a phone's keyboard leaves of the page.
      const { context, page } = await openContext({ width: 390, height: 420, phone: true });
      try {
        await opened(page, "page-plain", scale);
        const text = page.getByRole("textbox", { name: "Page text" });
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        await newLine(page);
        await page.keyboard.type("The tide turns again.");
        await waitFor("the new line over the bar", async () => {
          const line = await box(text.locator("p").last());
          return line.y + line.height <= (await box(bar)).y + 1;
        });
        const last = await page.evaluate(() => {
          type El = { childElementCount: number; textContent: string; closest(s: string): El | null; getBoundingClientRect(): { bottom: number } };
          const w = globalThis as unknown as { document: { scrollingElement: { scrollTop: number; scrollHeight: number }; querySelectorAll(s: string): ArrayLike<El> } };
          w.document.scrollingElement.scrollTop = w.document.scrollingElement.scrollHeight;
          return Math.max(...Array.from(w.document.querySelectorAll("main *")).filter((el) => el.childElementCount === 0 && el.textContent.trim() !== "" && el.closest('[role="toolbar"], .hoard-sr') === null).map((el) => el.getBoundingClientRect().bottom));
        });
        assert.ok(last <= (await box(bar)).y - 32 * (scale / 100) + 1, `the page's end comes clear of the bar: ${JSON.stringify([last, await box(bar)])}`);
        await bar.getByRole("button", { name: "Link", exact: true }).tap();
        const field = bar.locator("input").last();
        await field.waitFor();
        await field.fill("The");
        await page.getByRole("option").first().waitFor();
        const [whole, link] = [await box(bar), await box(bar.getByRole("button", { name: "Link", exact: true }))];
        assert.ok(whole.y >= -0.5 && Math.abs(whole.y + whole.height - 420) < 1 && Math.abs(whole.width - 390) < 1, `the bar in a window 390 by 420: ${JSON.stringify(whole)}`);
        assert.ok(link.y >= whole.y && link.y + link.height <= 420, `its icons stay in view: ${JSON.stringify(link)}`);
      } finally {
        await context.close();
      }
    });

    test(`a press right after the page was scrolled counts, at ${scale}%`, async () => {
      const { context, page } = await openContext(PHONE);
      try {
        await opened(page, "members", scale);
        const revoke = page.getByRole("button", { name: /^Revoke/ }).first();
        await revoke.scrollIntoViewIfNeeded();
        await sleep(600);
        await hurried(page);
        await page.evaluate(() => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, -40));
        const at = await box(revoke);
        await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
        await askedOf(page).waitFor({ timeout: 3_000 });
      } finally {
        await context.close();
      }
    });
  }

  /** Every question that ends in a red button, by the screen it is on, what is pressed for it and that button. The last thing on a page asks there. */
  const asks: ReadonlyArray<{ name: string; as: "dm" | "player"; path: () => string; opener: (page: Page) => Locator; line?: (page: Page) => Locator; red: (page: Page) => Locator }> = [
    { name: "delete account", as: "dm", path: () => "/account", opener: (page) => page.getByRole("button", { name: "Delete account", exact: true }), red: (page) => page.getByRole("button", { name: "Delete my account", exact: true }) },
    { name: "delete campaign", as: "dm", path: () => `/c/${world.campaign}/settings`, opener: (page) => page.getByRole("button", { name: "Delete campaign", exact: true }), red: (page) => page.getByRole("button", { name: "Delete for everyone", exact: true }) },
    { name: "leave campaign", as: "player", path: () => `/c/${world.campaign}/settings`, opener: (page) => page.getByRole("button", { name: "Leave campaign", exact: true }), red: (page) => page.getByRole("group").getByRole("button", { name: "Leave", exact: true }) },
    { name: "delete now", as: "dm", path: () => `/c/${world.campaign}/trash`, opener: (page) => page.getByRole("button", { name: /^Delete now/ }).last(), red: (page) => page.getByRole("button", { name: "Delete for good", exact: true }) },
    {
      name: "remove a member",
      as: "dm",
      path: () => `/c/${world.campaign}/members`,
      opener: (page) => page.getByRole("button", { name: /^Role of .+: Player$/ }),
      line: (page) => page.getByRole("button", { name: "Remove from campaign", exact: true }),
      red: (page) => page.getByRole("group").getByRole("button", { name: "Remove", exact: true }),
    },
    { name: "delete a secret", as: "dm", path: () => `/c/${world.campaign}/pages/${world.person}`, opener: (page) => page.getByRole("button", { name: "Delete secret", exact: true }), red: (page) => page.getByRole("group", { name: /^Delete this secret/ }).getByRole("button", { name: "Delete secret", exact: true }) },
  ];

  // Half of a small phone's height, as over its keyboard, is too short for most of them.
  for (const [size, scale] of [[PHONE, 100], [SIZES[0]!, 130], [{ ...SIZES[0]!, height: 320 }, 130]] as const) {
    test(`a question's red button comes up clear of the finger that asked, at the page's end too, at ${size.width} by ${size.height} px and ${scale}%`, async () => {
      const wrong: string[] = [];
      for (const as of ["dm", "player"] as const) {
        const { context, page } = await openContext(size);
        try {
          for (const ask of asks.filter((a) => a.as === as)) {
            const screen = { name: ask.name, as, path: ask.path() };
            await screenAccount(context, server, world, screen);
            await showScreen(page, server, screen);
            await lookFromAnotherTab(page, { scale, easyFont: false });
            const edges = async (part: Locator) => {
              const { x, y, width, height } = await box(part);
              return { left: x, right: x + width, top: y, bottom: y + height };
            };
            const opener = ask.opener(page);
            await opener.waitFor();
            // As far down in the window as the page lets it stand, where the question has the least room.
            await page.evaluate((by) => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, by), (await edges(opener)).bottom + 6 - size.height);
            // A press counts again half a second after what moved.
            await sleep(600);
            let pressed = await edges(opener);
            const asked = (await opener.getAttribute("aria-label")) ?? (await opener.textContent());
            const tap = () => page.touchscreen.tap((pressed.left + pressed.right) / 2, (pressed.top + pressed.bottom) / 2);
            await tap();
            if (ask.line !== undefined) {
              const line = ask.line(page);
              await line.scrollIntoViewIfNeeded();
              await sleep(600);
              pressed = await edges(line);
              await tap();
            }
            const red = ask.red(page);
            await red.waitFor();
            await settledLook(page);
            await shots.take(page, `asks-${ask.name.replaceAll(" ", "-")}-${size.width}x${size.height}-${scale}`, { fullPage: false });
            const now = await edges(red);
            const clear = now.top >= pressed.bottom + 3.5 || now.bottom <= pressed.top - 3.5 || now.left >= pressed.right || now.right <= pressed.left;
            if (!clear) wrong.push(`${ask.name}: pressed at ${pressed.top} to ${pressed.bottom}, its red button at ${now.top} to ${now.bottom}`);
            // Nor may what stands after the question come up there, as a page's text, which would bring the keyboard. What opened it may stay.
            const after = await page.evaluate(
              ({ x, ys }) => {
                type El = { closest(s: string): El | null; getAttribute(name: string): string | null; textContent: string };
                const { document } = globalThis as unknown as { document: { elementFromPoint(x: number, y: number): El | null } };
                const there = ys.map((y) => document.elementFromPoint(x, y)?.closest('button, a, input, select, label, [contenteditable="true"] p') ?? null);
                return there.filter((el) => el !== null).map((el) => el.getAttribute("aria-label") ?? el.textContent);
              },
              { x: (pressed.left + pressed.right) / 2, ys: [pressed.top + 2, (pressed.top + pressed.bottom) / 2, pressed.bottom - 2] },
            );
            for (const name of new Set(after)) if (name !== asked) wrong.push(`${ask.name}: "${name}" stands where the finger was`);
            // The half window, and at 130% a member's removal with all it says, are too tall to show with their question.
            const fits = size.height > 320 && !(scale === 130 && ask.name === "remove a member");
            if (fits && (now.top < 0 || now.bottom > size.height)) wrong.push(`${ask.name}: its red button is off the screen, at ${now.top} to ${now.bottom}`);
          }
        } finally {
          await context.close();
        }
      }
      assert.deepEqual(wrong, []);
    });
  }

  /**
   * What of a notice cannot be read or pressed while the text's bar stands:
   * each of its controls and its words, once it is in the window's middle,
   * or as near to it as the page scrolls, has to be what a tap there hits,
   * and to lie whole in the window. Nor may it cross the header or the bar.
   */
  const hidden = (notice: Locator): Promise<string[]> =>
    notice.evaluate((el) => {
      type Box = { left: number; right: number; top: number; bottom: number };
      type El = { textContent: string; contains(other: El | null): boolean; closest(s: string): El | null; matches(s: string): boolean; querySelectorAll(s: string): ArrayLike<El>; scrollIntoView(where: { block: "center"; behavior: "instant" }): void; getBoundingClientRect(): Box; checkVisibility(): boolean };
      const w = globalThis as unknown as { innerWidth: number; innerHeight: number; document: { elementFromPoint(x: number, y: number): El | null; querySelectorAll(s: string): ArrayLike<El> } };
      const parts = Array.from((el as unknown as El).querySelectorAll("p, button")).filter((part) => part.checkVisibility() && part.textContent.trim() !== "" && part.getBoundingClientRect().right - part.getBoundingClientRect().left > 2);
      return parts.flatMap((part) => {
        const said = `"${part.textContent.trim().slice(0, 30)}"`;
        part.scrollIntoView({ block: "center", behavior: "instant" });
        const { left, right, top, bottom } = part.getBoundingClientRect();
        if (top < -0.5 || bottom > w.innerHeight + 0.5 || left < -0.5 || right > w.innerWidth + 0.5) return [`${said} is not whole in the window: ${top} to ${bottom} of ${w.innerHeight}`];
        const over = [top + 2, (top + bottom) / 2, bottom - 2].flatMap((y) => [left + 2, (left + right) / 2, right - 2].map((x) => w.document.elementFromPoint(x, y))).find((there) => there === null || !(part.contains(there) || there.contains(part)));
        const across = Array.from(w.document.querySelectorAll('header, [role="toolbar"]')).filter((bar) => {
          const box = bar.getBoundingClientRect();
          return Math.min(right, box.right) - Math.max(left, box.left) > 0.5 && Math.min(bottom, box.bottom) - Math.max(top, box.top) > 0.5;
        });
        return [...(over === undefined ? [] : [`"${over?.textContent.trim().slice(0, 30)}" lies over ${said}`]), ...across.map((bar) => `${said} crosses "${bar.textContent.trim().slice(0, 30)}"`)];
      });
    });

  // At 915 by 412 the text's bar stands at the page's top at every size. A phone of 667 by 375 has it over the keyboard at 115% and up.
  for (const [width, height] of [[915, 412], [844, 390], [667, 375]] as const) {
    test(`each lasting notice shows whole, clear of the header and the text's bar, on a phone held sideways at ${width} by ${height} px`, async () => {
      const wrong: string[] = [];
      const { context, page } = await openContext({ width, height, phone: true });
      const text = page.getByRole("textbox", { name: "Page text" });
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      const at = async (name: string, notice: Locator, written = true) => {
        await notice.waitFor();
        for (const scale of [100, 115, 130] as const) {
          await lookFromAnotherTab(page, { scale, easyFont: false });
          // A bar that went at another size would lie over nothing.
          if (written) await waitFor(`the text's bar beside ${name} at ${scale}%`, async () => (await bar.isVisible()) || null);
          for (const problem of [...(await hidden(notice)), ...(await layoutProblems(page, { width, height, phone: true, scales: [] }, "The Docks of Saltmere"))]) wrong.push(`${name} at ${scale}%: ${problem}`);
          await shots.take(page, `look-notice-${name}-${width}-${scale}`, { fullPage: false });
        }
        await lookFromAnotherTab(page, DEFAULT_LOOK);
      };
      try {
        await opened(page, "page", 100);
        await updatedBanner(page);
        await textWritable(page);
        await text.locator("p").last().click();
        await bar.waitFor();
        await at("reload", page.getByRole("status", { name: "Connection" }));

        await opened(page, "page", 100);
        await page.getByRole("button", { name: "Cover", exact: true }).click();
        await page.getByRole("button", { name: "Remove cover" }).click();
        const cover = page.getByRole("status").filter({ hasText: "Cover removed." });
        await cover.waitFor();
        await text.locator("p").last().click();
        await bar.waitFor();
        await at("cover", cover);
        await cover.getByRole("button", { name: "Undo" }).click();
        await page.getByText("Cover is back.").waitFor();

        // An image that the server refuses holds the save, with **Remove image**.
        await page.route("**/body", async (route) => {
          refusedHere.push(route.request().url());
          const ids = /"asset":"([^"]+)"/.exec(route.request().postData() ?? "")?.slice(1) ?? [];
          await route.fulfill({ status: 400, json: { error: "image_refused", ids } });
        });
        await newLine(page);
        await page.keyboard.type("The tide turns again.");
        await at("image", page.getByRole("status").filter({ has: page.getByRole("button", { name: "Remove image", exact: true }) }));

        // Nobody writes in an archived campaign, so its banner has the header alone beside it.
        await db.query("update campaigns set archived_at = now() where id = $1", [world.fresh]);
        await opened(page, "day-one", 100);
        await at("archived", page.getByRole("region", { name: "Archived" }), false);
      } finally {
        await db.query("update campaigns set archived_at = null where id = $1", [world.fresh]);
        await context.close();
      }
      assert.deepEqual(wrong, []);
    });
  }

  test("the text bar's icons take one row, or two that look meant, at every width and size, and one that scrolls where they would take three, with a finger's at 44 px", async () => {
    /** How many controls each of the bar's rows holds, the least width of an icon in the layout, and whether the row scrolls sideways. */
    const rowsOf = (page: Page, scale: number) =>
      page.getByRole("combobox", { name: "Text style" }).evaluate((select, by) => {
        type El = { tagName: string; children: ArrayLike<El>; parentElement: El; hasAttribute(name: string): boolean; getBoundingClientRect(): { top: number; width: number } };
        const row = (select as unknown as El).parentElement;
        const controls = Array.from(row.children).filter((one) => ["BUTTON", "SELECT"].includes(one.tagName));
        const tops = controls.map((one) => Math.round(one.getBoundingClientRect().top));
        const icons = controls.filter((one) => one.tagName === "BUTTON").map((one) => Math.round((one.getBoundingClientRect().width / by) * 10) / 10);
        return { rows: [...new Set(tops)].map((top) => tops.filter((other) => other === top).length), icon: Math.min(...icons), scrolls: row.hasAttribute("data-scrolls-sideways") };
      }, scale / 100);
    const wrong: string[] = [];
    const found = new Map<string, Awaited<ReturnType<typeof rowsOf>>>();
    for (const [size, sizes] of [
      [PHONE, [[320, 640], [360, 740], [390, 844]]],
      [LAPTOP, [[768, 1024], [1024, 768], [1280, 800], [1440, 900]]],
    ] as const) {
      const { context, page } = await openContext(size);
      try {
        for (const scale of [100, 115, 130] as const) {
          await opened(page, "page-plain", scale);
          await page.getByRole("textbox", { name: "Page text" }).locator("p").last().click();
          for (const [width, height] of sizes) {
            await page.setViewportSize({ width, height });
            await settledLook(page);
            const bar = await rowsOf(page, scale);
            const where = `${width} px at ${scale}%`;
            found.set(where, bar);
            if (bar.rows.length > 2 || Math.min(...bar.rows) < 3) wrong.push(`${where}: rows of ${bar.rows.join(" and ")}`);
            if (bar.icon < (size.phone ? 44 : 36)) wrong.push(`${where}: an icon ${bar.icon} px wide`);
            await shots.take(page, `bar-icons-${width}-${scale}`, { fullPage: false });
          }
        }
      } finally {
        await context.close();
      }
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(found.get("1280 px at 100%")?.rows, [14], "a usual laptop's in one row");
    assert.deepEqual([found.get("320 px at 100%")?.scrolls, found.get("360 px at 100%"), found.get("390 px at 100%")], [true, { rows: [6, 8], icon: 44, scrolls: false }, { rows: [7, 7], icon: 44, scrolls: false }]);
  });

  /** Each control of the text's bar, and of the rows that came into it, that is under 44 by 44 px of the layout. */
  const smallInBar = (page: Page, scale: number) =>
    page.getByRole("toolbar", { name: "Formatting" }).evaluate((bar, by) => {
      type El = { ariaLabel: string | null; textContent: string; querySelectorAll(s: string): ArrayLike<El>; getBoundingClientRect(): { width: number; height: number } };
      return Array.from((bar as unknown as El).querySelectorAll("button, select, input, a[href]")).flatMap((one) => {
        const { width, height } = one.getBoundingClientRect();
        const [wide, tall] = [width, height].map((px) => Math.round((px / by) * 10) / 10);
        return width === 0 || (wide! >= 44 && tall! >= 44) ? [] : [`${one.ariaLabel ?? one.textContent.trim()} is ${wide} by ${tall} px`];
      });
    }, scale / 100);

  for (const finger of [true, false])
    test(`every button of the text's bar is 44 by 44 px or more on a phone${finger ? "" : " whose browser says that it has no finger"}, with a link, a table or words of the save in the bar or without`, async () => {
      const wrong: string[] = [];
      const { context, page } = await openContext({ width: 390, height: 844, phone: finger });
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      const press = (name: string) => bar.getByRole("button", { name, exact: true }).click();
      const measured = async (state: string) => {
        for (const scale of [100, 130] as const) {
          await lookFromAnotherTab(page, { scale, easyFont: false });
          for (const [width, height] of [[320, 640], [360, 740], [390, 844], [768, 1024]] as const) {
            // Beside a mouse alone the icons of the bar at the page's top may be less wide.
            if (!finger && width / (scale / 100) >= 640) continue;
            await page.setViewportSize({ width, height });
            await settledLook(page);
            for (const problem of await smallInBar(page, scale)) wrong.push(`${width} px at ${scale}%, ${state}: ${problem}`);
          }
        }
        await lookFromAnotherTab(page, DEFAULT_LOOK);
        await page.setViewportSize({ width: 390, height: 844 });
      };
      try {
        await opened(page, "page-plain", 100);
        await newLine(page);
        await measured("alone");
        await press("Link");
        await measured("with the link field");
        await bar.getByRole("combobox", { name: "Address or page" }).fill("https://example.com/tide");
        await press("Save link");
        await page.locator('.hoard-editor a[href="https://example.com/tide"]').click();
        await bar.getByRole("button", { name: "Remove link", exact: true }).waitFor();
        await measured("with a link");
        await newLine(page);
        await press("Table");
        await bar.getByRole("group", { name: "Table" }).waitFor();
        await measured("with a table");
        await page.route("**/body", async (route) => {
          refusedHere.push(route.request().url());
          await route.fulfill({ status: 400, json: { error: "bad_request" } });
        });
        await page.keyboard.type("Low tide.");
        await bar.locator("[data-bar-status]").waitFor();
        await measured("with a table and words of the save");
        await newLine(page);
        await bar.getByRole("group", { name: "Table" }).waitFor({ state: "detached" });
        await measured("with words of the save");
      } finally {
        await context.close();
        await plainAgain();
      }
      assert.deepEqual(wrong, []);
    });

  test("the text bar's icons grow to a finger's 44 px as soon as the browser has a finger beside the mouse", { skip: IN_WEBKIT && "Playwright's WebKit takes no finger while a page is open" }, async () => {
    const { context, page } = await openContext({ width: 1024, height: 768, phone: false });
    try {
      await opened(page, "page-plain", 100);
      await page.getByRole("textbox", { name: "Page text" }).locator("p").last().click();
      assert.notDeepEqual(await smallInBar(page, 100), [], "a mouse's icons");
      const devtools = await context.newCDPSession(page);
      await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      await settledLook(page);
      assert.deepEqual(await smallInBar(page, 100), []);
    } finally {
      await context.close();
    }
  });

  for (const name of ["Text style", "Divider"])
    test(`the text bar keeps its buttons, and the focus on ${name} in sight, as a phone is turned on its side and back and its letters grow`, async () => {
      type El = { focus(): void; parentElement: El; children: ArrayLike<El>; hasAttribute(name: string): boolean; getBoundingClientRect(): { left: number; right: number } };
      type Kept = { document: { activeElement: El | null }; kept: { row: El; controls: El[]; control: El } };
      const { context, page } = await openContext(PHONE);
      try {
        await opened(page, "page-plain", 100);
        await page.getByRole("textbox", { name: "Page text" }).locator("p").last().click();
        const control = page.getByRole("toolbar", { name: "Formatting" }).getByLabel(name, { exact: true });
        await control.evaluate((el) => {
          const one = el as unknown as El;
          one.focus();
          (globalThis as unknown as Kept).kept = { row: one.parentElement, controls: Array.from(one.parentElement.children), control: one };
        });
        for (const [width, height, scale, scrolls] of [[320, 640, 100, true], [844, 390, 100, false], [390, 844, 100, false], [390, 844, 115, true], [844, 390, 115, false], [320, 640, 115, true]] as const) {
          const where = `${width} px at ${scale}%`;
          await lookFromAnotherTab(page, { scale, easyFont: false });
          await page.setViewportSize({ width, height });
          const row = () =>
            page.evaluate(() => {
              const { document: d, kept } = globalThis as unknown as Kept;
              const { row, controls, control } = kept;
              const [box, own] = [row.getBoundingClientRect(), control.getBoundingClientRect()];
              return { scrolls: row.hasAttribute("data-scrolls-sideways"), same: controls.length === row.children.length && controls.every((one, i) => one === row.children[i]), focused: d.activeElement === control, seen: own.left >= box.left - 0.5 && own.right <= box.right + 0.5 };
            });
          await settledLook(page);
          assert.deepEqual(await row(), { scrolls, same: true, focused: true, seen: true }, where);
        }
      } finally {
        await context.close();
      }
    });

  test("the text bar's icons are laid out anew in the frame after the bar has another width, and not one later", async () => {
    type El = { closest(s: string): El; hasAttribute(name: string): boolean; parentElement: El };
    type Win = { laid: Promise<boolean>; ResizeObserver: new (run: () => void) => { observe(el: El): void }; requestAnimationFrame(run: () => void): void };
    const { context, page } = await openContext(PHONE);
    try {
      await opened(page, "page-plain", 100);
      await page.getByRole("textbox", { name: "Page text" }).locator("p").last().click();
      await page.getByRole("combobox", { name: "Text style" }).evaluate((el) => {
        const w = globalThis as unknown as Win;
        const row = (el as unknown as El).parentElement;
        let told = 0;
        // Told after the bar's own watch, and so in the frame after it too.
        w.laid = new Promise((resolve) => new w.ResizeObserver(() => told++ > 0 && w.requestAnimationFrame(() => resolve(row.hasAttribute("data-scrolls-sideways")))).observe(row.closest("[role='toolbar']")));
      });
      await settledLook(page);
      await page.setViewportSize({ width: 320, height: 640 });
      assert.equal(await page.evaluate(() => (globalThis as unknown as Win).laid), true, "one row that scrolls");
    } finally {
      await context.close();
    }
  });

  test("the phone's bar is one row that scrolls sideways on a 320 px phone, ending in an icon that is plainly one while more come", async () => {
    const { context, page } = await openContext(SIZES[0]!);
    try {
      for (const scale of [130, 100] as const) {
        await opened(page, "page-plain", scale);
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        await newLine(page);
        await bar.waitFor();
        /** How much of the button at the row's end shows and how much doesn't, in px of the layout. */
        const cutAt = (name: string) =>
          bar.getByRole("button", { name, exact: true }).evaluate((button, by) => {
            type El = { querySelectorAll(s: string): ArrayLike<El>; closest(s: string): El; getBoundingClientRect(): { left: number; right: number } };
            const row = (button as unknown as El).closest("[data-scrolls-sideways]");
            const end = row.getBoundingClientRect().right;
            const cut = Array.from(row.querySelectorAll("button, select"), (one) => one.getBoundingClientRect()).find((one) => one.left < end && one.right > end);
            return cut === undefined ? null : { shows: (end - cut.left) / by, hidden: (cut.right - end) / by };
          }, scale / 100);
        /** The row that holds the button of this name: the tops of all its buttons, and how much of its strength it keeps at its end where it dims. */
        const rowOf = (name: string) =>
          bar.getByRole("button", { name, exact: true }).evaluate((button) => {
            type El = { querySelectorAll(s: string): ArrayLike<El>; closest(s: string): El | null; getBoundingClientRect(): { top: number } };
            const w = globalThis as unknown as { getComputedStyle(el: El): { maskImage: string } };
            const row = (button as unknown as El).closest("[data-scrolls-sideways]");
            if (row === null) return null;
            return { tops: [...new Set(Array.from(row.querySelectorAll("button")).map((b) => Math.round(b.getBoundingClientRect().top)))].length, keeps: Number(/rgba\(0, 0, 0, ([\d.]+)\)/.exec(w.getComputedStyle(row).maskImage)?.[1] ?? 1) };
          });
        /** Scrolls the row to its end, as a finger does. */
        const toEnd = (name: string) =>
          bar.getByRole("button", { name, exact: true }).evaluate((button) => {
            const row = (button as unknown as { closest(s: string): { scrollLeft: number; scrollWidth: number } }).closest("[data-scrolls-sideways]");
            row.scrollLeft = row.scrollWidth;
          });
        assert.deepEqual(await rowOf("Undo"), { tops: 1, keeps: 0.5 });
        const last = await cutAt("Undo");
        // More of it than half its icon, within the whole px that the browser gives a button's place in.
        assert.ok(last !== null && last.shows > 23 && last.hidden > 17, `the row ends inside a button: ${JSON.stringify(last)}`);
        if (scale === 130) {
          /** The buttons that stand within 24 px of the row's end, in the layout, once the keyboard has come to them from the row's start. */
          const faded = await bar.getByRole("button", { name: "Undo", exact: true }).evaluate((button, by) => {
            type El = { focus(): void; textContent: string; ariaLabel: string | null; querySelectorAll(s: string): ArrayLike<El>; getBoundingClientRect(): { right: number }; scrollLeft: number; scrollWidth: number; clientWidth: number };
            const row = (button as unknown as { closest(s: string): El }).closest("[data-scrolls-sideways]");
            const reached = Array.from(row.querySelectorAll("button:enabled")).map((one) => {
              one.focus();
              const more = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
              return { name: one.ariaLabel ?? one.textContent, in: more && one.getBoundingClientRect().right > row.getBoundingClientRect().right - by + 1 };
            });
            return { reached: reached.length, scrolled: row.scrollLeft > 0, in: reached.filter((one) => one.in).map((one) => one.name) };
          }, 24 * 1.3);
          assert.ok(faded.reached >= 6 && faded.scrolled, JSON.stringify(faded));
          assert.deepEqual(faded.in, []);
          await toEnd("Undo");
          await waitFor("the fade gone at the row's end", async () => (await rowOf("Undo"))?.keeps === 1);
        }
        await shots.take(page, `bar-rows-${scale}`, { fullPage: false });
      }
    } finally {
      await context.close();
    }
  });

  test("a phone has a table's tools in one line over the icons, two that add and three dots with the rest, and the keyboard stays", async () => {
    // As high as the page is over a phone's keyboard, and on the smallest one held upright.
    for (const [width, height, scales] of [[320, 380, [130, 100]], [390, 508, [130, 100]]] as const) {
      const { context, page } = await openContext({ width, height, phone: true });
      try {
        for (const scale of scales) {
          const at = `${width} px at ${scale}%`;
          await opened(page, "page-plain", scale);
          const bar = page.getByRole("toolbar", { name: "Formatting" });
          const text = page.getByRole("textbox", { name: "Page text" });
          await newLine(page);
          const rows = text.locator("tr");
          const before = await rows.count();
          await bar.getByRole("button", { name: "Table", exact: true }).tap();
          const tools = bar.getByRole("group", { name: "Table", exact: true });
          await tools.waitFor();
          await sleep(600);
          const line = await box(tools);
          assert.ok(line.height <= 54 * (scale / 100), `${at}: one line, ${line.height} px`);
          const dots = tools.getByRole("button", { name: "More for this table", exact: true });
          for (const tool of [tools.getByRole("button", { name: "Add row below", exact: true }), tools.getByRole("button", { name: "Add column right", exact: true }), dots]) {
            const { x, width: wide, height: tall } = await box(tool);
            assert.ok(wide >= 44 && tall >= 44 && x >= 0 && x + wide <= width, `${at}: ${JSON.stringify({ x, wide, tall })}`);
          }
          assert.ok(width - (await box(dots)).x < 60 * (scale / 100), `${at}: the dots stand at the right end`);
          assert.equal(await tools.getByRole("button", { name: /^Delete/ }).count(), 0, `${at}: nothing red over the icons`);
          await dots.tap();
          const menu = tools.getByRole("group", { name: "More for this table" });
          await menu.waitFor();
          const list = await box(menu);
          assert.ok(list.x >= 0 && list.x + list.width <= width && list.y >= 0 && list.y + list.height <= height, `${at}: the list stands whole in the window: ${JSON.stringify(list)}`);
          assert.deepEqual(await menu.getByRole("button").allInnerTexts(), ["Add row above", "Add column left", "Delete row", "Delete column", "Delete table"]);
          await shots.take(page, `table-tools-${width}-${scale}`, { fullPage: false });
          const writes = () => text.evaluate((el) => el === (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement);
          assert.equal(await writes(), true, `${at}: the text keeps the cursor, and with it the keyboard`);
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "detached" });
          assert.equal(await writes(), true, `${at}: also once Escape shut the list`);
          await sleep(600);
          await dots.tap();
          await menu.getByRole("button", { name: "Add row above", exact: true }).tap();
          await waitFor(`${at}: another row`, async () => (await rows.count()) === before + 4 || null);
          assert.equal(await menu.count(), 0, `${at}: a pick shuts the list`);
          await sleep(600);
          await dots.tap();
          await menu.getByRole("button", { name: "Delete table", exact: true }).tap();
          await waitFor(`${at}: the table gone`, async () => (await rows.count()) === before || null);
          assert.equal(await writes(), true);
        }
      } finally {
        await context.close();
      }
    }
  });

  test("Escape shuts one thing at a time: the / list or the @ list over the text, and then the table's own list", async () => {
    const { context, page } = await openContext(PHONE);
    try {
      await opened(page, "page-plain", 100);
      await newLine(page);
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await bar.getByRole("button", { name: "Table", exact: true }).tap();
      const tools = bar.getByRole("group", { name: "Table", exact: true });
      for (const [typed, name] of [[" /he", "Blocks"], [" @Mir", "Pages"]] as const) {
        await sleep(600);
        await page.keyboard.type(typed);
        const list = page.getByRole("listbox", { name });
        await list.getByRole("option").first().waitFor();
        await tools.getByRole("button", { name: "More for this table", exact: true }).tap();
        const menu = tools.getByRole("group", { name: "More for this table" });
        await menu.waitFor();
        assert.equal(await list.count(), 1, `${name}: both stand open`);
        await page.keyboard.press("Escape");
        await list.waitFor({ state: "detached" });
        assert.equal(await menu.count(), 1, `${name}: the table's list stays`);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
      }
    } finally {
      await context.close();
      await plainAgain();
    }
  });

  test("a long press on three dots shows their name and opens nothing, and a tap opens their list", { skip: IN_WEBKIT && "Playwright holds a finger down in Chrome alone" }, async () => {
    const { context, page } = await openContext(PHONE);
    try {
      await opened(page, "page-plain", 100);
      const cdp = await context.newCDPSession(page);
      const tip = page.getByRole("tooltip");
      const held = async (dots: Locator, name: string) => {
        const { x, y, width, height } = await box(dots);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
        await tip.waitFor();
        assert.equal(await tip.textContent(), name);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(300);
        assert.equal(await dots.getAttribute("aria-expanded"), "false", `${name}: the name alone`);
        await tip.waitFor({ state: "detached" });
        await dots.tap();
        await waitFor(`${name}'s list`, async () => (await dots.getAttribute("aria-expanded")) === "true" || null);
        await page.keyboard.press("Escape");
      };
      await held(page.getByRole("button", { name: "Page actions", exact: true }), "Page actions");
      await newLine(page);
      const bar = page.getByRole("toolbar", { name: "Formatting" });
      await bar.getByRole("button", { name: "Table", exact: true }).tap();
      const dots = bar.getByRole("button", { name: "More for this table", exact: true });
      await dots.waitFor();
      await sleep(600);
      await held(dots, "More for this table");
    } finally {
      await context.close();
      await plainAgain();
    }
  });

  test("a button of the text's bar that is off says why as it is pressed, also far down a page, where the line over the text is out of sight", async () => {
    const pages = `/api/campaigns/${world.campaign}/pages`;
    const cell = (text: string) => ({ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
    const doc = { type: "doc", content: [{ type: "table", content: Array.from({ length: 100 }, (_, i) => ({ type: "tableRow", content: [cell(`Berth ${i + 1}`)] })) }] };
    for (const size of [PHONE, LAPTOP]) {
      // A page for each, since what is written on one is saved.
      const { page: made } = await post<{ page: { id: string } }>(server, world.dm, pages, { type: "lore", title: "Every berth" });
      await post(server, world.dm, `${pages}/${made.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc, newLinks: {} });
      const { context, page } = await openContext(size);
      try {
        await useSession(context, server, world.dm);
        await page.goto(`${server.origin}/c/${world.campaign}/pages/${made.id}`);
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        const text = page.getByRole("textbox", { name: "Page text" });
        // By force where the button is off, which Playwright would wait to come on.
        const press = (what: Locator, force = false) => (size.phone ? what.tap({ force }) : what.click({ force }));
        for (const [row, inSight] of [["Berth 1", true], ["Berth 90", false]] as const) {
          await page.getByRole("button", { name: "Add text", exact: true }).waitFor();
          await press(text.getByText(row, { exact: true }));
          await bar.getByRole("group", { name: "Table", exact: true }).waitFor();
          await sleep(600);
          for (const [button, why] of [["Add row below", "A table holds up to 100 rows."], ["Make secret", "Select some text first."]] as const) {
            await press(bar.getByRole("button", { name: button, exact: true }), true);
            const said = page.getByRole("status").filter({ hasText: why });
            await said.waitFor();
            if (inSight) assert.equal(await bar.locator("[data-bar-status]").count(), 0, `${size.width} px, ${button}: said once`);
            else await bar.locator("[data-bar-status]", { hasText: why }).waitFor();
          }
          await shots.take(page, `look-says-why-${size.width}-${inSight ? "top" : "far"}`, { fullPage: false });
          assert.equal(await text.locator("tr").count(), 100);
        }
        if (size.phone) {
          // By keys, whose focus is in the list: a line that is off leaves it on the dots, or the bar would go with it.
          const dots = bar.getByRole("button", { name: "More for this table", exact: true });
          const focused = () => page.evaluate(() => {
            const { activeElement: at } = (globalThis as unknown as { document: { activeElement: { ariaLabel: string | null; textContent: string } | null } }).document;
            return at?.ariaLabel ?? at?.textContent;
          });
          const off = bar.getByRole("button", { name: "Add row above", exact: true });
          await dots.focus();
          await page.keyboard.press("Enter");
          await off.waitFor();
          assert.equal(await off.evaluate((line) => (globalThis as unknown as { document: { getElementById(id: string): { textContent: string } | null } }).document.getElementById((line as unknown as { getAttribute(name: string): string | null }).getAttribute("aria-describedby") ?? "")?.textContent), "A table holds up to 100 rows.");
          // Safari's Tab goes past buttons.
          await off.focus();
          await page.keyboard.press("Enter");
          await off.waitFor({ state: "detached" });
          await bar.locator("[data-bar-status]", { hasText: "A table holds up to 100 rows." }).waitFor();
          assert.equal(await focused(), "More for this table");
          await page.keyboard.press("Enter");
          await off.waitFor();
          await bar.getByRole("button", { name: "Add column left", exact: true }).focus();
          await page.keyboard.press("Enter");
          await waitFor("another column", async () => (await text.locator("tr").first().locator("td").count()) === 2 || null);
          assert.equal(await focused(), "Page text", "a line that acts leaves the focus in the text");
          await press(bar.getByRole("button", { name: "Make secret", exact: true }), true);
          await bar.locator("[data-bar-status]", { hasText: "Select some text first." }).waitFor();
        }
        // Words said of no text chosen go once some is, while the line over the text stays as it was.
        await page.keyboard.press("Shift+ArrowLeft");
        await bar.locator("[data-bar-status]").waitFor({ state: "detached" });
        assert.equal(await page.getByRole("status").filter({ hasText: "Select some text first." }).count(), 1);
        // Offline the bar says where the text is, and an answer to a press comes before that.
        let drop = () => {};
        const dropped = new Promise<void>((go) => (drop = go));
        await page.route("**/body", async (route) => {
          await dropped;
          await route.abort("internetdisconnected");
        });
        await context.setOffline(true);
        await page.keyboard.press("ArrowRight");
        await page.keyboard.type(" x");
        const says = bar.locator("[data-bar-status]");
        await says.waitFor();
        const save = await says.textContent();
        await press(bar.getByRole("button", { name: "Image", exact: true }), true);
        await waitFor(`${size.width} px: why Image is off`, async () => (await says.textContent()) === "You can add images once you're back online." || null);
        // The save's first try fails after the words said that there is no connection, so it is no news.
        const lost = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/body"));
        drop();
        await lost;
        await sleep(300);
        assert.equal(await says.textContent(), "You can add images once you're back online.", `${size.width} px: after a try that failed offline`);
        await page.unroute("**/body");
        await page.keyboard.press("ArrowLeft");
        await waitFor(`${size.width} px: the words of the save again`, async () => (await says.textContent()) === save || null);
        await press(bar.getByRole("button", { name: "Image", exact: true }), true);
        await waitFor(`${size.width} px: why Image is off, said again`, async () => (await says.textContent()) !== save || null);
        await page.keyboard.type("y");
        await waitFor(`${size.width} px: the words of the save after a letter`, async () => (await says.textContent()) === save || null);
        // It goes as the connection is back.
        await press(bar.getByRole("button", { name: "Image", exact: true }), true);
        await waitFor(`${size.width} px: why Image is off, the last time`, async () => (await says.textContent()) !== save || null);
        await context.setOffline(false);
        await says.waitFor({ state: "detached" });
        if (size.phone) {
          // A retry's seconds are no news, nor is the try itself, so the reason stays through them. A save that has failed for good is.
          let status = 503;
          let [asked, answer] = [0, () => {}];
          let answered = Promise.resolve();
          const hold = () => (answered = new Promise<void>((go) => (answer = go)));
          await page.route("**/body", async (route) => {
            asked++;
            await answered;
            if (status === 200) return route.continue();
            if (status === 400) refusedHere.push(route.request().url());
            await route.fulfill({ status, json: { error: status === 503 ? "busy" : status === 507 ? "storage" : "bad_request" } });
          });
          const next = (seconds: number) => page.getByText(new RegExp(`Trying again in ${seconds} seconds?`)).first().waitFor({ state: "attached" });
          const why = "Select some text first.";
          const pressedOff = async (what: string) => {
            await press(bar.getByRole("button", { name: "Make secret", exact: true }), true);
            await waitFor(`why Make secret is off, ${what}`, async () => (await says.textContent()) === why || null);
          };
          await page.keyboard.type("z");
          await next(1);
          hold();
          await pressedOff("a second before the next try");
          await waitFor("the next try", async () => asked === 2 || null);
          await sleep(300);
          assert.equal(await says.textContent(), why, "while the next try is under way");
          answer();
          await next(4);
          assert.equal(await says.textContent(), why, "after it failed the same way");
          await next(2);
          assert.equal(await says.textContent(), why, "two seconds later");
          // Another reason is news.
          status = 507;
          await waitFor("the save that fails for another reason", async () => (await says.textContent()) === "Saving… The server is short of space, so your changes wait on this device." || null);
          // After a save that went through the same failure is news again. The connection's return sends that save at once, where the retry can be 30 seconds away.
          status = 200;
          await context.setOffline(true);
          await context.setOffline(false);
          await waitFor("saved", async () => (await page.locator("main").getByText("Saved", { exact: true }).count()) > 0 || null);
          status = 503;
          hold();
          await page.keyboard.type("w");
          await pressedOff("before the next letter's save fails");
          answer();
          await waitFor("the save that fails again", async () => /^Saving… Trying again/.test((await says.textContent()) ?? "") || null);
          status = 400;
          const failed = "Not saved. The reason is at the top of the page.";
          await waitFor("the save that failed for good", async () => (await says.textContent()) === failed || null);
          // An edit sends it once more, and the same refusal is news again.
          hold();
          await page.keyboard.type("q");
          await pressedOff("before the refused text goes again");
          answer();
          await waitFor("the save that failed for good once more", async () => (await says.textContent()) === failed || null);
          // The connection's return ends the reason also where the words of the save are the same as before.
          await context.setOffline(true);
          await press(bar.getByRole("button", { name: "Image", exact: true }), true);
          await waitFor("why Image is off, over a save that failed", async () => (await says.textContent()) === "You can add images once you're back online." || null);
          await context.setOffline(false);
          await waitFor("the save that failed, once back online", async () => (await says.textContent()) === failed || null);
        }
      } finally {
        await context.close();
        await db.query("delete from pages where id = $1", [made.id]);
      }
    }
  });

  test("a wide window's bar has what deletes in a table at its right end, on a line of its own", async () => {
    for (const { width, height } of [{ width: 768, height: 1024 }, LAPTOP]) {
      const { context, page } = await openContext({ width, height, phone: false });
      try {
        await opened(page, "page-plain", 100);
        await newLine(page);
        const bar = page.getByRole("toolbar", { name: "Formatting" });
        await bar.getByRole("button", { name: "Table", exact: true }).click();
        const tools = bar.getByRole("group", { name: "Table", exact: true });
        await tools.waitFor();
        await shots.take(page, `table-tools-${width}`, { fullPage: false });
        const [whole, last, add, deletes] = [await box(tools), await box(tools.getByRole("button", { name: "Delete table", exact: true })), await box(tools.getByRole("button", { name: "Add column right", exact: true })), await box(tools.getByRole("button", { name: "Delete row", exact: true }))];
        assert.ok(Math.abs(whole.x + whole.width - (last.x + last.width) - 4) < 1, `${width} px: ${JSON.stringify({ whole, last })}`);
        assert.ok(deletes.y >= add.y + add.height && Math.abs(deletes.y - last.y) < 1, `${width} px: a line of their own`);
      } finally {
        await context.close();
      }
    }
  });

  test("every button that takes a second line looks the same at it, and one with a sign keeps each line beside it, in a layout under 320 px", async () => {
    const { context, page } = await openContext(SIZES[0]!);
    const looks = new Map<string, string[]>();
    // A second device, without which there are no others to sign out.
    await signInCookie(server, world.dm);
    try {
      for (const screen of lookScreens(world).filter((s) => ["account-open", "settings", "join", "sso-question-new", "sso-question-join", "sso-confirm"].includes(s.name))) {
        await screenAccount(context, server, world, screen);
        await showScreen(page, server, screen);
        await lookFromAnotherTab(page, LARGE_EASY);
        // A line of a card is a row as wide as its card, whose words start at its edge.
        const found = await page.locator('[data-kind]:not([data-kind="openLine"])').evaluateAll((all) => {
          type El = { textContent: string; previousElementSibling: El | null; querySelector(s: string): El | null; getBoundingClientRect(): { right: number } };
          const w = globalThis as unknown as { document: { createRange(): { selectNodeContents(n: El): void; getClientRects(): ArrayLike<{ top: number; left: number }> } }; getComputedStyle(el: El): Record<string, string> };
          return (all as unknown as El[]).flatMap((el) => {
            const range = w.document.createRange();
            const words = el.querySelector("[data-words]") ?? el;
            range.selectNodeContents(words);
            const rects = Array.from(range.getClientRects());
            if (new Set(rects.map((r) => Math.round(r.top))).size < 2) return [];
            const s = w.getComputedStyle(el);
            const sign = words.previousElementSibling?.getBoundingClientRect().right;
            const lines = sign === undefined ? w.getComputedStyle(words).textAlign : [...new Set(rects.map((r) => `${Math.round((r.left - sign) / 1.3)} px after its sign`))].join(" and ");
            return [[`${lines}, ${s.paddingTop} over and ${s.paddingBottom} under`, el.textContent]];
          });
        });
        for (const [as, words] of found) looks.set(as!, [...(looks.get(as!) ?? []), `${screen.name}: ${words}`]);
      }
    } finally {
      await context.close();
    }
    assert.deepEqual([...looks.keys()].sort(), ["8 px after its sign, 8px over and 8px under", "center, 8px over and 8px under"], JSON.stringify([...looks]));
    assert.ok([...looks.values()].flat().length >= 4, JSON.stringify([...looks]));
  });
});

test("a button's words are measured without the strip that a finger finds past them, which hides none that reach past it", async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const button = (words: number) => `<button data-kind="act" style="position: relative; display: block; width: 100px; height: 44px; margin: 0; border: 0; padding: 0; text-align: left"><span style="display: inline-block; width: ${words}px">Remove?</span><span data-hangs="" style="position: absolute; top: 0; bottom: 0; left: 100%; width: 16px"></span></button>`;
    const found: string[][] = [];
    for (const words of [80, 110]) {
      await page.setContent(`<div id="root" style="width: 300px">${button(words)}</div>`);
      found.push(await page.evaluate(buttonsPast));
    }
    assert.deepEqual(found, [[], ['"Remove?" holds 110 px of words in 100 px']]);
  } finally {
    await context.close();
  }
});

test("every button keeps its words inside it and itself inside its place, on a 320 px phone whose reader's letters are twice as large", async () => {
  const size = SIZES[0]!;
  const problems: string[] = [];
  const screens = new Map(lookScreens(world).map((s) => [s.name, s]));
  // A second device, without which there are no others to sign out.
  await signInCookie(server, world.dm);
  const { context, page } = await openContext(size);
  try {
    for (const screen of screens.values()) {
      await screenAccount(context, server, world, screen);
      await showScreen(page, server, screen);
      await page.evaluate(doubleLetters);
      const found = await page.evaluate(buttonsPast);
      if (found.length > 0) await shots.take(page, `look-doubled-${screen.name}`);
      problems.push(...found.map((problem) => `${screen.name}: ${problem}`));
    }
  } finally {
    await context.close();
  }
  for (const layer of LOOK_LAYERS) {
    const over = await openContext(size);
    try {
      const screen = screens.get(layer.screen)!;
      await screenAccount(over.context, server, world, screen);
      await showScreen(over.page, server, screen);
      await layer.open(over.page);
      await settledLook(over.page);
      await over.page.evaluate(doubleLetters);
      const found = await over.page.evaluate(buttonsPast);
      if (found.length > 0) await shots.take(over.page, `look-doubled-${layer.name}`, { fullPage: false });
      problems.push(...found.map((problem) => `${layer.name}: ${problem}`));
    } finally {
      await over.context.close();
    }
  }
  assert.deepEqual(problems, []);
});

test("a member's name keeps its words whole beside a role twice as large, on a 320 px phone", async () => {
  const { context, page } = await openContext(SIZES[0]!);
  try {
    const members = lookScreens(world).find((s) => s.name === "members")!;
    await screenAccount(context, server, world, members);
    await showScreen(page, server, members);
    await page.evaluate(doubleLetters);
    assert.deepEqual((await checkWords(page)).filter((word) => /Bartholomew|Quickfingers/.test(word)), []);
  } finally {
    await context.close();
  }
});

test("a 320 px phone at 130% shows whole what a new page is named and who sees it", async () => {
  const { context, page } = await openContext(SIZES[0]!);
  const cut = (of: Locator) =>
    of.evaluateAll((found) =>
      (found as unknown as { textContent: string; scrollWidth: number; clientWidth: number; querySelectorAll(s: string): ArrayLike<{ textContent: string; scrollWidth: number; clientWidth: number }> }[]).flatMap((el) => Array.from(el.querySelectorAll("span")).filter((s) => s.clientWidth > 0 && s.scrollWidth > s.clientWidth).map((s) => s.textContent)),
    );
  try {
    for (const easyFont of [false, true]) {
      const mention = LOOK_LAYERS.find((l) => l.name === "mention")!;
      const written = lookScreens(world).find((s) => s.name === mention.screen)!;
      await screenAccount(context, server, world, written);
      await showScreen(page, server, written);
      await lookFromAnotherTab(page, { scale: 130, easyFont });
      await mention.open(page);
      const create = page.getByRole("option", { name: /^Create / });
      await create.waitFor();
      await settledLook(page);
      assert.deepEqual(await cut(create), [], "the row that creates a page");
      await shots.take(page, `look-create-row-320-130${easyFont ? "-easy" : ""}`, { fullPage: false });
      await plainAgain();
    }
  } finally {
    await context.close();
  }
});

test("a page named in the text breaks between lines as its sentence does, its cover at its first word and its mark at its last", async () => {
  const pages = `/api/campaigns/${world.campaign}/pages`;
  const { page: made } = await post<{ page: { id: string } }>(server, world.dm, pages, { type: "lore", title: "Road notes" });
  const [mention, linked] = [crypto.randomUUID(), crypto.randomUUID()];
  const line = (...content: unknown[]) => ({ type: "paragraph", content });
  const words = (text: string, ...marks: unknown[]) => ({ type: "text", text, marks });
  const doc = {
    type: "doc",
    content: [
      line(words("They met "), { type: "pageMention", attrs: { link: mention, text: "Mira" } }, words(" by the docks.")),
      line(words("They met "), words("the harbormaster of Saltmere and its bells", { type: "pageLink", attrs: { link: linked } }), words(" by the docks.")),
    ],
  };
  await post(server, world.dm, `${pages}/${made.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc, newLinks: { [mention]: world.person, [linked]: world.person } });
  await post(server, world.dm, `${pages}/${made.id}/audience`, { audience: "party" });
  try {
    for (const [account, body] of [[world.dm, ".hoard-editor"], [world.player, ".hoard-body"]] as const) {
      const { context, page } = await openContext(SIZES[0]!);
      try {
        await useSession(context, server, account);
        // The body drawn without the editor stays while the editor's code never comes.
        if (body === ".hoard-body") await context.route("**/assets/PageEditor-*", () => undefined);
        await page.goto(`${server.origin}/c/${world.campaign}/pages/${made.id}`);
        const text = page.locator(body);
        await text.locator(".hoard-mention-cover").waitFor();
        const problems: string[] = [];
        let ran = 0;
        for (const scale of [100, 130] as const) {
          await lookFromAnotherTab(page, { scale, easyFont: false });
          // Each width breaks the lines at another word.
          for (let width = 200; width <= 284; width++) {
            await text.evaluate((el, px) => ((el as unknown as { parentElement: { style: Record<string, string> } }).parentElement.style.width = `${px}px`), width / (scale / 100));
            const found = await text.evaluate(nameBreaks);
            problems.push(...found.wrong.map((problem) => `${width} px at ${scale}%: ${problem}`));
            if (found.ran) ran++;
          }
          await shots.take(page, `look-named-in-text-${body.slice(7)}-320-${scale}`, { fullPage: false });
        }
        assert.deepEqual(problems, [], body);
        assert.ok(ran > 0, `${body} never broke a name between lines`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await db.query("delete from pages where id = $1", [made.id]);
  }
});

/** The text that is written in, its cursor, and where the cursor and the characters on both sides of it stand. `breaks` is the first space that a line ends with. */
function writing(text: unknown): { text: string; at: number; breaks: number; cursor: Spot; before: Spot; after: Spot } {
  type Rect = { left: number; right: number; top: number; bottom: number };
  type Range = { setStart(n: unknown, i: number): void; setEnd(n: unknown, i: number): void; getClientRects(): ArrayLike<Rect>; getBoundingClientRect(): Rect };
  const { document, getSelection } = globalThis as unknown as { document: { createRange(): Range }; getSelection(): { anchorOffset: number; getRangeAt(i: number): Range } };
  const words = (text as { querySelector(selector: string): { firstChild: { data: string } } }).querySelector("p").firstChild;
  const character = (i: number): Rect => {
    const range = document.createRange();
    range.setStart(words, i);
    range.setEnd(words, i + 1);
    return Array.from(range.getClientRects()).at(-1)!;
  };
  const spot = ({ left, right, top, bottom }: Rect) => ({ left, right, middle: (top + bottom) / 2 });
  const { data } = words;
  const at = getSelection().anchorOffset;
  const breaks = Array.from(data).findIndex((is, i) => is === " " && data[i + 1] !== " " && character(i + 1).top > character(0).bottom - 2);
  return { text: data, at, breaks, cursor: spot(getSelection().getRangeAt(0).getBoundingClientRect()), before: spot(character(Math.max(at, 1) - 1)), after: spot(character(Math.min(at, data.length - 1))) };
}
type Spot = { left: number; right: number; middle: number };

test("a space typed where a line breaks keeps its room, the cursor goes over it both ways, and Backspace takes it back (ICONS-SOL-03)", async () => {
  const pages = `/api/campaigns/${world.campaign}/pages`;
  const { page: made } = await post<{ page: { id: string } }>(server, world.dm, pages, { type: "lore", title: "Bell notes" });
  const sentence = "The harbor bells ring twice when the fog comes in over the bay.";
  await post(server, world.dm, `${pages}/${made.id}/body`, { baseRev: 0, saveId: crypto.randomUUID(), doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: sentence }] }] } });
  const { context, page } = await openContext(LAPTOP);
  try {
    await useSession(context, server, world.dm);
    await page.goto(`${server.origin}/c/${world.campaign}/pages/${made.id}`);
    const text = page.locator(".hoard-editor");
    await text.getByText(sentence).click();
    await page.getByRole("toolbar", { name: "Formatting" }).waitFor();
    // From a line with room for more spaces at its end to one that its last word fills.
    for (let width = 212; width >= 160; width -= 4) {
      await text.evaluate((el, px) => ((el as unknown as { parentElement: { style: Record<string, string> } }).parentElement.style.width = `${px}px`), width);
      const { at: from, breaks } = await text.evaluate(writing);
      const [said, spaced] = [sentence, `${sentence.slice(0, breaks)} ${sentence.slice(breaks)}`];
      for (let i = 0; i < Math.abs(from - breaks); i++) await page.keyboard.press(from < breaks ? "ArrowRight" : "ArrowLeft");
      const stands = async (key: string | null, at: number, is: string) => {
        if (key !== null) await page.keyboard.press(key);
        await waitFor(`the cursor at ${at}`, async () => (await text.evaluate(writing)).at === at);
        const found = await text.evaluate(writing);
        const how = `${key} at ${width} px: ${JSON.stringify(found)}`;
        assert.equal(found.text, is, how);
        // At a line's end the browser may say either side, the end of this line or the start of the next.
        const beside = (x: number, spot: Spot) => Math.abs(found.cursor.left - x) <= 1 && Math.abs(found.cursor.middle - spot.middle) <= 2;
        assert.ok(beside(found.before.right, found.before) || beside(found.after.left, found.after), how);
        if (is[at - 1] === " ") assert.ok(found.before.right - found.before.left > 2, `the space keeps its room, ${how}`);
      };
      await stands(null, breaks, said);
      await stands("Space", breaks + 1, spaced);
      await stands("ArrowRight", breaks + 2, spaced);
      await stands("ArrowLeft", breaks + 1, spaced);
      await stands("ArrowLeft", breaks, spaced);
      await stands("ArrowRight", breaks + 1, spaced);
      await stands("Backspace", breaks, said);
    }
  } finally {
    await context.close();
    await db.query("delete from pages where id = $1", [made.id]);
  }
});

/** The three screens the provider's button is part of, on a server that has none, at the narrowest layout there is. */
describe("without a sign-in provider", () => {
  before(async () => {
    await server.stop();
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { TRUST_CF_CONNECTING_IP: "1" } });
  });

  test("Sign in, Sign up and Account lay out on a 320 px phone at 130%", async () => {
    const [phone] = SIZES;
    const { context, page } = await openContext(phone!);
    const problems: string[] = [];
    try {
      const screens = lookScreens(world).filter((s) => ["sign-in", "sign-up", "account-open"].includes(s.name));
      assert.equal(screens.length, 3);
      for (const screen of screens) {
        await screenAccount(context, server, world, screen);
        await showScreen(page, server, screen);
        await lookFromAnotherTab(page, LARGE_EASY);
        assert.equal((await drawnLook(page)).zoom, "1.3");
        assert.equal(await page.getByText(PROVIDER_NAME).count(), 0, `${screen.name} offers no provider`);
        for (const problem of await layoutProblems(page, phone!, "")) problems.push(`${screen.name}: ${problem}`);
        await shots.take(page, `look-${screen.name}-no-provider-320-130`);
      }
    } finally {
      await context.close();
    }
    assert.deepEqual(problems, []);
  });
});

test("no page logged an error of its own, a refusal by its policy included", () => {
  // Signed out, the account's route answers 401, another account's sign-in 409, a cancelled trip to the provider 400, and two tests 503, one of them 507 as well. The test provider, at an address of its own, has no icon. One test takes the network away, which each browser says in its own words.
  const asked = /Failed to load resource: (the server responded with a status of (401|409|503|507|400 \(Bad Request\) \(\S+\/api\/sso\/finish|404 \(Not Found\) \(http:\/\/127\.0\.0\.1:\d+\/favicon\.ico)|net::ERR_INTERNET_DISCONNECTED|WebKit encountered an internal error)/;
  // One test holds the editor's file back for good, and where it lasts, WebKit names that file and what came with it.
  // WebKit counts these seconds from the window's load, so it can name an editor asked for just before they are over too.
  // So its run lets this through for any file under /assets/. Chrome's still names a file preloaded for nothing.
  const namedTooSoon = (line: string) =>
    IN_WEBKIT && line.startsWith(`The resource ${server.origin}/assets/`) && line.includes(" was preloaded using link preload but not used within a few seconds ");
  const lines = consoles.flatMap((c) => [...c.errors, ...c.warnings]).filter((line) => !asked.test(line) && !namedTooSoon(line));
  // One line for each, so a refusal by the server itself still counts, on the same page too.
  for (const url of refusedHere) {
    const at = lines.indexOf(`Failed to load resource: the server responded with a status of 400 (Bad Request) (${url})`);
    assert.notEqual(at, -1, `the browser says that ${url} was refused`);
    lines.splice(at, 1);
  }
  assert.deepEqual(lines, []);
});
