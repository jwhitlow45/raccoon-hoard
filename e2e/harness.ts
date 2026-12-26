import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, webkit, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { PRESS_AGAIN_MS } from "../client/lib/pressAgain.ts";
import { fromEnvironment, TEST_APP_ROLE, testDatabaseUrl } from "../server/testing.ts";

/**
 * Plumbing for the browser tests: the real server as a child process, the
 * way the Docker image runs it, numbered screenshots and each page's
 * console.
 *
 * The shape of raccoon-vtt's e2e/harness.ts at commit d2768be0: startServer,
 * Shots, ConsoleWatch and the pinned Chrome are its own, cut down to what
 * the shell needs.
 */

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

export const DATABASE_URL = testDatabaseUrl();
/** CI's is 3200 rather than RaccoonVTT's 3100, so the two suites can run at once. */
export const E2E_PORT = port(fromEnvironment("E2E_PORT", "a free port for the browser tests' server, such as 3200"));

function port(text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw new Error("E2E_PORT is not a port: name a free one, such as 3200.");
  return n;
}
export const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR ?? "test-results/e2e-screenshots";

export type Server = {
  origin: string;
  /** Everything the process printed, for a failure message. */
  output(): string;
  /** SIGTERM, then wait for the graceful shutdown to exit. */
  stop(): Promise<number | null>;
};

/** Whether something takes connections on `port` here. */
function portTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

/**
 * Starts `node server/main.ts` serving dist/, as the image does, and waits
 * until it says that it listens, and for /healthz. A port that another
 * server holds is refused, since that one answers /healthz too, and the
 * tests would run against its build. It runs in development so the server takes a plain HTTP
 * origin, the address the browser opens. `env` adds settings, such as
 * DEV_MAIL_DIR for a server with email. Its app role is the tests' shared
 * one, so no run leaves a role behind for the database it is given, and its
 * IMAGE_DIR is its own (`newImageDir()`), removed once the process exits.
 */
export async function startServer(opts: { port: number; databaseUrl: string; env?: Record<string, string> }): Promise<Server> {
  if (await portTaken(opts.port)) throw new Error(`Port ${opts.port} is another server's: stop that one, or set E2E_PORT to a free port`);
  if (!existsSync(path.join(ROOT, "dist", "index.html"))) throw new Error("dist/ has no build: run `pnpm build` first (`pnpm test:e2e` does)");
  const origin = `http://localhost:${opts.port}`;
  const imageDir = newImageDir();
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ["server/main.ts"], { cwd: ROOT, env: serverEnv(opts, imageDir), stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    rmSync(imageDir, { recursive: true, force: true });
    throw err;
  }
  let out = "";
  child.stdout?.on("data", (b: Buffer) => (out += b.toString("utf8")));
  child.stderr?.on("data", (b: Buffer) => (out += b.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code))).finally(() => rmSync(imageDir, { recursive: true, force: true }));
  let alive = true;
  void exited.then(() => (alive = false));
  const unwatch = watchOutput(() => out);

  const deadline = Date.now() + 20_000;
  for (;;) {
    if (!alive) {
      unwatch();
      throw new Error(`The server exited during startup:\n${out}`);
    }
    try {
      if (out.includes("Server listening at ") && (await fetch(`http://127.0.0.1:${opts.port}/healthz`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      unwatch();
      throw new Error(`The server did not answer /healthz within 20 s:\n${out}`);
    }
    await sleep(100);
  }

  return {
    origin,
    output: () => out,
    async stop() {
      unwatch();
      if (!alive) return exited;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const code = await exited;
      clearTimeout(timer);
      return code;
    },
  };
}

/**
 * Each server's output, how much of it a test that ended has already been
 * given, and whether the server stopped, which the next test's end drops.
 */
const watched = new Set<{ output: () => string; seen: number; stopped: boolean }>();

/** Whether a test is running, rather than a suite's hook, which no test's report covers. */
let inTest = false;
beforeEach(() => {
  inTest = true;
});

/**
 * Has each test that fails print the error lines its servers logged while
 * it ran, `request failed` among them, under the test's own result. A
 * browser test sees only the page, and the server's side of a failure, a
 * route's 500 or a job that broke, is otherwise lost with the process. The
 * lines are the server's own log, which names no secret.
 */
afterEach(async (context) => {
  inTest = false;
  // Node's own field, which @types/node 24 names only on a suite's context. Missing, nothing is printed.
  const t = context as unknown as { passed?: boolean; diagnostic(message: string): void };
  const failed = t.passed === false;
  if (failed && watched.size > 0) await sleep(100); // A line written as the test failed can still be in the pipe.
  for (const server of watched) {
    const lines = serverErrorLines(server.output(), server.seen);
    server.seen = lines.end;
    if (failed) for (const line of lines.errors) t.diagnostic(`server: ${line}`);
    if (server.stopped) watched.delete(server);
  }
});

/**
 * Counts `output` among the servers whose error lines a failed test
 * prints. Returns the call for its stop, after which the end of the test
 * it stopped in still reports the lines no test has read, and then drops
 * it (WAITING-SOL-02). A stop in a suite's hook drops it at once, so its
 * lines never show under a later suite's failure (WAITING-SOL-05).
 */
export function watchOutput(output: () => string): () => void {
  const server = { output, seen: output().length, stopped: false };
  watched.add(server);
  return () => {
    if (inTest) server.stopped = true;
    else watched.delete(server);
  };
}

/**
 * The whole lines of a server's output from `from` on that its logger wrote
 * at error or above, and where the last whole line ends, so the next test
 * starts there. Output that is not a log line, such as a stack Node wrote,
 * is left out.
 */
export function serverErrorLines(output: string, from: number): { errors: string[]; end: number } {
  const end = output.lastIndexOf("\n") + 1;
  if (end <= from) return { errors: [], end: from };
  const errors = output
    .slice(from, end)
    .split("\n")
    .filter((line) => {
      try {
        const level = (JSON.parse(line) as { level?: unknown }).level;
        return typeof level === "number" && level >= 50;
      } catch {
        return false;
      }
    });
  return { errors, end };
}

/**
 * A fresh IMAGE_DIR for one browser test's server, owner only, outside the
 * repository. A server's hourly cleanup and orphan sweep move to the trash
 * the files under its IMAGE_DIR that no row of its own database names, so a
 * test's server, on a database of its own, never shares development's
 * folder, or another server's (docs/design/m4b-images.md, commit 5's As
 * built).
 */
export function newImageDir(): string {
  return mkdtempSync(path.join(tmpdir(), "hoard-e2e-images-"));
}

/** The environment a test's server starts with: development's settings, its port, its database and its own IMAGE_DIR, then `opts.env`. */
export function serverEnv(opts: { port: number; databaseUrl: string; env?: Record<string, string> }, imageDir: string): NodeJS.ProcessEnv {
  const origin = `http://localhost:${opts.port}`;
  return {
    ...process.env,
    NODE_ENV: "development",
    PORT: String(opts.port),
    HOST: "127.0.0.1",
    PUBLIC_ORIGIN: origin,
    DATABASE_URL: opts.databaseUrl,
    DATABASE_APP_ROLE: TEST_APP_ROLE,
    IMAGE_DIR: imageDir,
    ...opts.env,
  };
}

/**
 * Both taps of a Remove that asks on its own spot
 * (client/components/AskTwice.tsx). The second one counts only half a
 * second after the first.
 */
export async function tapTwice(button: Locator, tap: (button: Locator) => Promise<void> = (b) => b.click()): Promise<void> {
  await tap(button);
  await sleep(600);
  await tap(button);
}

/** Opens a line of a card of lines (client/components/Folds.tsx), unless it is open already. */
export async function openLine(part: Locator): Promise<void> {
  const line = part.getByRole("heading").getByRole("button");
  if ((await line.getAttribute("aria-expanded")) === "false") await line.click();
}

/** One of the two steps on a DM's Home, whose line opens it. A finished one is shut when the page opens. */
export function homeStep(page: Page, n: 1 | 2): { step: Locator; line: Locator } {
  const step = page.getByRole("region", { name: new RegExp(`^Step ${n}: `) });
  return { step, line: step.getByRole("heading").getByRole("button") };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls until `check` returns something truthy, or fails with `what`. */
export async function waitFor<T>(what: string, check: () => T | Promise<T>, timeoutMs = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const last = await check();
    if (last) return last as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(50);
  }
}

/**
 * Set, every launch that asks for the system Google Chrome (`channel:
 * "chrome"`) runs this executable instead. CI sets it to a pinned Chrome for
 * Testing, so a runner image update cannot change the browser under a run.
 * Unset, the system Chrome runs, as on a developer's machine.
 */
const CHROME_PATH = process.env.E2E_CHROME_PATH;

/** Runs `ready` on every context `browser` makes from here on. Each suite makes its own contexts, so this goes on `newContext()` rather than in each suite's `open()`. */
function onEachContext(browser: Browser, ready: (context: BrowserContext) => Promise<void> | void): void {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    await ready(context);
    return context;
  };
}

export async function launchChrome({ args = [] }: { args?: string[] } = {}) {
  const browser = await chromium.launch({ ...(CHROME_PATH ? { executablePath: CHROME_PATH } : { channel: "chrome" }), headless: process.env.E2E_HEADED !== "1", args });
  console.error(`e2e browser: Chrome ${browser.version()}${CHROME_PATH ? " (E2E_CHROME_PATH)" : " (system)"}`);
  onEachContext(browser, unhurriedPresses);
  // E2E_CPU_THROTTLE=20 runs every page's CPU 20 times slower, through its DevTools session, to look for the races a slow
  // runner meets.
  const rate = Number(process.env.E2E_CPU_THROTTLE ?? 0);
  if (rate > 1) {
    onEachContext(browser, (context) => {
      context.on("page", (page) => void context.newCDPSession(page).then((cdp) => cdp.send("Emulation.setCPUThrottlingRate", { rate })).catch(() => undefined));
    });
  }
  return browser;
}

/**
 * Set, `launchBrowser()` runs this build of Playwright's WebKit, by its
 * `pw_run.sh`, in place of Chrome. It is the engine of Safari and of every
 * iPhone browser, and gives rectangles, clicks and fields under the
 * interface size answers of its own (docs/design/m6-players.md, section
 * 5.12). CI's webkit job sets it to the build its Playwright expects.
 */
const WEBKIT_PATH = process.env.E2E_WEBKIT_PATH;
/** Whether `launchBrowser()` runs WebKit. An empty path runs Chrome, as none does. */
export const IN_WEBKIT = Boolean(WEBKIT_PATH);

/** The browser for a suite that runs in both engines, one a run. */
export async function launchBrowser(): Promise<Browser> {
  if (!IN_WEBKIT) return launchChrome();
  const browser = await webkit.launch({ executablePath: WEBKIT_PATH, headless: process.env.E2E_HEADED !== "1" });
  console.error(`e2e browser: WebKit ${browser.version()} (E2E_WEBKIT_PATH)`);
  onEachContext(browser, unhurriedPresses);
  return browser;
}

type Presses = { MouseEvent: { prototype: object }; Event: { prototype: object } };

/**
 * Stamps every press on the page `later` milliseconds after it was made. A
 * test answers what a press brought up at once, sooner than anyone could
 * read it, and `usePressGuard()` (client/components/rowsInPlace.ts) takes
 * such a press for the second tap of a double tap. Stamped later, it counts
 * as one that somebody made who had read it, and no test waits. Each kind
 * of press moves by the same time, so how long a swipe took stays true.
 * Runs in the page, so it names nothing outside itself.
 */
function unhurried(later: number): void {
  const { MouseEvent, Event } = globalThis as unknown as Presses;
  // Read anew each time, since a page whose clock a test holds has its own.
  Object.defineProperty(MouseEvent.prototype, "timeStamp", { configurable: true, get: function (this: object) { return (Reflect.get(Event.prototype, "timeStamp", this) as number) + later; } });
}

/** Has every page of `context` stamp its presses late. Twice the guard's time, since a press can come before what it answers has finished drawing. */
async function unhurriedPresses(context: BrowserContext): Promise<void> {
  await context.addInitScript(unhurried, 2 * PRESS_AGAIN_MS);
}

/** Gives the page's presses the time they are made at, for a test of a second tap too early to be meant. */
export async function hurried(page: Page): Promise<void> {
  await page.evaluate(() => void Reflect.deleteProperty((globalThis as unknown as Presses).MouseEvent.prototype, "timeStamp"));
}

/**
 * Stops the page's clock, a minute later than it is. A clock put in starts
 * the page's own time at 0 again, and a guard that has heard of a move
 * holds its time from before, so every press would come before that move.
 */
export async function stopClock(page: Page): Promise<void> {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
}

/**
 * Lets the browser draw. A guard that measures learns of a move only then,
 * so one that is not drawn yet would count as made at whatever time a test
 * gives the page's clock next.
 */
export async function draws(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Drawn = new (run: () => void) => { observe(el: object): void; disconnect(): void };
    const { ResizeObserver, document } = globalThis as unknown as { ResizeObserver: Drawn; document: { documentElement: object } };
    // Not `requestAnimationFrame()`, which waits for the clock held.
    return new Promise<void>((drawn) => {
      const next = new ResizeObserver(() => {
        next.disconnect();
        drawn();
      });
      next.observe(document.documentElement);
    });
  });
}

/**
 * Stops the page's clock, so every press from here on is made at one
 * moment, as a double tap's two nearly are, however slow the machine,
 * until `pastDoubleTap()`. What still loads above a button has to be there
 * before, since it would move the button under the held clock.
 */
export async function holdClock(page: Page): Promise<void> {
  await draws(page);
  await stopClock(page);
  await hurried(page);
}

/**
 * Moves the held clock past a double tap, so the next press counts as one
 * of its own. The browser draws first (`draws()`).
 */
export async function pastDoubleTap(page: Page): Promise<void> {
  await draws(page);
  await page.clock.runFor(PRESS_AGAIN_MS);
}

/**
 * The middle of a control, once it is in view and takes a tap with nothing
 * over it, for one that lands there whatever stands there by then. Not
 * found by a trial click: the page hears that as a press, so the guard
 * against a double tap would stand at this very place already, and a test
 * of it would pass with no guard of its own (WORDS-OPUS-8).
 */
export async function spotOf(target: Locator): Promise<{ x: number; y: number }> {
  await target.scrollIntoViewIfNeeded();
  return waitFor(`${String(target)} in view with nothing over it`, async () => {
    const box = await target.boundingBox();
    if (box === null || !(await target.isEnabled())) return null;
    const spot = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const clear = await target.evaluate((el, { x, y }) => {
      type El = { contains(other: unknown): boolean; scrollIntoView(where: { block: "center" }): void };
      const { document } = globalThis as unknown as { document: { elementFromPoint(x: number, y: number): unknown } };
      const control = el as unknown as El;
      if (control.contains(document.elementFromPoint(x, y))) return true;
      control.scrollIntoView({ block: "center" });
      return false;
    }, spot);
    return clear ? spot : null;
  });
}

/**
 * Stands `target`, which a press has just brought in, where that press
 * landed. What comes up right there depends on the window's size and on
 * the page's length, and any of it can.
 */
export async function standsAt(target: Locator, spot: { x: number; y: number }): Promise<void> {
  await target.waitFor();
  await target.evaluate((el, { x, y }) => {
    const { style } = el as unknown as { style: { setProperty(name: string, value: string): void } };
    for (const [name, value] of Object.entries({ position: "fixed", left: `${x - 12}px`, top: `${y - 12}px`, "z-index": "1000" })) style.setProperty(name, value);
  }, spot);
}

/** Numbered screenshots that never overwrite an earlier run's. `dir` null takes none. */
export class Shots {
  private next: number | null = null;
  readonly taken: string[] = [];
  readonly dir: string | null;

  constructor(dir: string | null) {
    this.dir = dir;
  }

  /** The whole page by default, the window alone for what covers it, such as a dialog. */
  async take(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<void> {
    if (!this.dir) return;
    if (this.next === null) {
      mkdirSync(this.dir, { recursive: true });
      const used = readdirSync(this.dir)
        .map((f) => /^(\d+)-/.exec(f)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number);
      this.next = used.length > 0 ? Math.max(...used) + 1 : 1;
    }
    let file: string;
    do file = path.join(this.dir, `${String(this.next++).padStart(3, "0")}-${name}.png`);
    while (existsSync(file));
    if (opts.fullPage ?? true) await wholePage(page, file);
    else await photograph(page, { path: file });
    this.taken.push(file);
  }
}

/** Pages with a picture on its way, whose refused stylesheet `ConsoleWatch` has yet to see. */
const beingPhotographed = new WeakSet<Page>();
const REFUSED_STYLESHEET = /^Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive/;

/**
 * Takes a picture. In WebKit, Playwright first puts a stylesheet of its
 * own, `body {}`, in the page, so its animations stand still
 * (`inPagePrepareForScreenshots` in playwright-core). The app's policy
 * allows no inline stylesheet and refuses that one too, aloud, which says
 * nothing of the app. So one such line a picture is left out, and a second
 * one, or one at any other time, still counts.
 */
async function photograph(page: Page, options: { path: string; fullPage?: boolean }): Promise<void> {
  if (WEBKIT_PATH) beingPhotographed.add(page);
  try {
    await page.screenshot(options);
  } finally {
    beingPhotographed.delete(page);
  }
}

/**
 * The whole page, taken as a window as tall as the page. Chrome draws a
 * page taller than its window (Playwright's `fullPage`, which asks for
 * `captureBeyondViewport`) by sizing the window to 1 px for a moment
 * first. A render in that moment reads every width query as false, so the
 * properties panel moves under the body and back, which mounts it again
 * and closes any step open in it, and the cover's button moves with
 * `useCoverWide()`. Only the height changes here, so no width query ever
 * flips. The width stays the window's: the layout checks catch a page
 * wider than it.
 *
 * A page the window cannot hold goes back to `fullPage`, with its moment
 * at 1 px: one taller than `TALLEST_WINDOW`, since Chrome cannot always
 * take a window 20,000 px tall, as two of the suite's shots are, and one
 * that still grows with the window after three sizes, as a part sized by
 * the window's height can. The harness says so on stderr, so a shot that
 * can move the panel is never taken without a word.
 */
export async function wholePage(page: Page, file: string): Promise<void> {
  const size = page.viewportSize();
  const tall = await pageHeight(page);
  if (size !== null && tall <= size.height) {
    await photograph(page, { path: file });
    return;
  }
  if (size !== null && tall <= TALLEST_WINDOW && (await inTallWindow(page, size, file))) return;
  if (size !== null) console.error(`e2e shot ${path.basename(file)}: the page outgrows any window up to ${TALLEST_WINDOW} px, so it is taken with fullPage`);
  await photograph(page, { path: file, fullPage: true });
}

/**
 * Takes the page in a window grown to its height, or answers false and
 * takes nothing once the page outgrows `TALLEST_WINDOW` or still outgrows
 * the window after three sizes. The window and its scroll are back as they
 * were either way. A page that closed during the shot keeps the error
 * that says so, rather than the one its window's restore then meets.
 */
async function inTallWindow(page: Page, size: { width: number; height: number }, file: string): Promise<boolean> {
  const at = await page.evaluate(() => [(globalThis as unknown as Win).scrollX, (globalThis as unknown as Win).scrollY] as const);
  let failed = false;
  try {
    let high = size.height;
    let tall = await pageHeight(page);
    // A part sized by the window's height, such as a picture at most 70vh, grows with it, so the page is measured again.
    for (let tries = 0; tries < 3 && tall > high; tries++) {
      if (tall > TALLEST_WINDOW) return false;
      high = tall;
      await page.setViewportSize({ width: size.width, height: high });
      tall = await pageHeight(page);
    }
    if (tall > high) return false;
    await drawn(page);
    await photograph(page, { path: file });
    return true;
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    // Drawn at its own size again before the test goes on, so a window shot right after shows no tiles of this one.
    const restore = async () => {
      await page.setViewportSize(size);
      await page.evaluate(([x, y]) => (globalThis as unknown as Win).scrollTo(x, y), at);
      await drawn(page);
    };
    if (failed) await restore().catch(() => undefined);
    else await restore();
  }
}

/**
 * Two frames, by which a window of a new size is drawn at it. An emulated
 * window draws its new size a frame late, and a picture taken before shows
 * the old window tiled. An observer calls back once a frame has drawn,
 * also while a test holds the page's clock still, which stops
 * `requestAnimationFrame` and would leave the picture waiting for good.
 */
function drawn(page: Page): Promise<void> {
  return page.evaluate(async () => {
    const w = globalThis as unknown as Win;
    for (let frames = 0; frames < 2; frames++) {
      await new Promise<void>((resolve) => {
        const seen = new w.IntersectionObserver(() => {
          seen.disconnect();
          resolve();
        });
        seen.observe(w.document.documentElement);
      });
    }
  });
}

function pageHeight(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as Win).document.documentElement.scrollHeight);
}

/** The tallest window, in CSS pixels, that `wholePage()` draws a page in. */
export const TALLEST_WINDOW = 12_288;

type Win = { scrollX: number; scrollY: number; scrollTo(x: number, y: number): void; IntersectionObserver: new (run: () => void) => { observe(target: unknown): void; disconnect(): void }; document: { documentElement: { scrollHeight: number } } };

/**
 * Console errors, warnings and uncaught exceptions. A Content Security
 * Policy or Trusted Types refusal arrives here as an error, so a page that
 * logs none ran within the policy.
 */
export class ConsoleWatch {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];

  attach(page: Page): void {
    page.on("console", (msg) => {
      const type = msg.type();
      if (type !== "error" && type !== "warning") return;
      // The first alone, the picture's own.
      if (REFUSED_STYLESHEET.test(msg.text()) && beingPhotographed.delete(page)) return;
      (type === "error" ? this.errors : this.warnings).push(`${msg.text()} (${msg.location().url})`);
    });
    page.on("pageerror", (err) => this.errors.push(`uncaught: ${err.stack || err.message || String(err)}`));
  }
}
