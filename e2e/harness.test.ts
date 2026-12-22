import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEVELOPMENT_IMAGE_DIR } from "../server/config.ts";
import type { Page } from "playwright-core";
import { newImageDir, ROOT, serverEnv, TALLEST_WINDOW, wholePage } from "./harness.ts";

/*
 * The browser tests' servers each run on a database of the test's own, and
 * a server's hourly cleanup and orphan sweep move to the trash the files
 * under its IMAGE_DIR that no row of its own database names
 * (docs/design/m4b-images.md, section 5.10). So each server gets an empty
 * IMAGE_DIR of its own, never development's folder, whatever the shell
 * sets, which `startServer()` removes once the server exits.
 */

test("each browser test's server gets an empty image folder of its own, outside the repository, whatever the shell's IMAGE_DIR", () => {
  const [one, two] = [newImageDir(), newImageDir()];
  const shell = process.env.IMAGE_DIR;
  try {
    assert.notEqual(one, two);
    for (const dir of [one, two]) {
      assert.deepEqual(readdirSync(dir), [], "made empty");
      assert.equal(statSync(dir).mode & 0o777, 0o700, "and its owner's alone");
      assert.ok(!path.resolve(dir).startsWith(ROOT), "outside the repository, so never development's data/images");
    }
    process.env.IMAGE_DIR = DEVELOPMENT_IMAGE_DIR;
    const env = serverEnv({ port: 4999, databaseUrl: "postgres://hoard:hoard@localhost:5436/hoard_e2e" }, one);
    assert.equal(env.IMAGE_DIR, one);
    assert.equal(env.DATABASE_URL, "postgres://hoard:hoard@localhost:5436/hoard_e2e");
    assert.equal(serverEnv({ port: 4999, databaseUrl: "x", env: { IMAGE_DIR: two } }, one).IMAGE_DIR, two, "a test may still name one itself");
  } finally {
    if (shell === undefined) delete process.env.IMAGE_DIR;
    else process.env.IMAGE_DIR = shell;
    for (const dir of [one, two]) rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(!existsSync(one));
});

/*
 * A whole-page shot sizes only the window's height, then puts the window
 * and its scroll back, and a page the window cannot hold goes to
 * Playwright's `fullPage` instead of being cut short. The stand-in page
 * runs the shot's own page functions against globals that play the
 * browser's, with a height that can follow the window's, as a part sized
 * by `vh` makes it.
 */
function standIn(content: (window: number) => number, opts: { closes?: boolean } = {}) {
  let window = { width: 1280, height: 800 };
  let scroll: [number, number] = [0, 240];
  let closed = false;
  const sizes: number[] = [];
  const shots: Array<{ fullPage: boolean; window: number; content: number }> = [];
  const said: string[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = { documentElement: { get scrollHeight() { return Math.round(content(window.height)); } } };
  Object.defineProperty(g, "scrollX", { configurable: true, get: () => scroll[0] });
  Object.defineProperty(g, "scrollY", { configurable: true, get: () => scroll[1] });
  g.scrollTo = (x: number, y: number) => void (scroll = [x, y]);
  g.requestAnimationFrame = (run: () => void) => setImmediate(run);
  const error = console.error;
  console.error = (words: string) => void said.push(words);
  const page = {
    viewportSize: () => ({ ...window }),
    setViewportSize: async (size: { width: number; height: number }) => {
      if (closed) throw new Error("page.setViewportSize: Target page, context or browser has been closed");
      window = { ...size };
      sizes.push(size.height);
    },
    evaluate: async <T, A>(run: (arg: A) => T, arg: A) => run(arg),
    screenshot: async (o: { fullPage?: boolean }) => {
      if (opts.closes) {
        closed = true;
        throw new Error("page.screenshot: Target page, context or browser has been closed");
      }
      shots.push({ fullPage: o.fullPage === true, window: window.height, content: Math.round(content(window.height)) });
    },
  };
  const end = () => {
    for (const key of ["document", "scrollX", "scrollY", "scrollTo", "requestAnimationFrame"]) delete g[key];
    console.error = error;
  };
  return { page: page as unknown as Page, sizes, shots, said, end, window: () => window, scroll: () => scroll };
}

test("a page taller than its window is taken in a window as tall as it, the width kept, and the window and its scroll put back", async () => {
  const s = standIn(() => 2_000);
  try {
    await wholePage(s.page, "001-tall.png");
    assert.deepEqual(s.shots, [{ fullPage: false, window: 2_000, content: 2_000 }]);
    assert.deepEqual(s.sizes, [2_000, 800]);
    assert.deepEqual(s.window(), { width: 1280, height: 800 });
    assert.deepEqual(s.scroll(), [0, 240]);
    assert.deepEqual(s.said, []);
  } finally {
    s.end();
  }
});

test("a page that fits its window is taken as the window, which never moves", async () => {
  const s = standIn(() => 500);
  try {
    await wholePage(s.page, "002-short.png");
    assert.deepEqual(s.shots, [{ fullPage: false, window: 800, content: 500 }]);
    assert.deepEqual(s.sizes, []);
  } finally {
    s.end();
  }
});

test("a part sized by the window's height that settles is measured again and taken whole", async () => {
  // A picture at most 70vh and at most 500 px tall, under 1,200 px of other parts.
  const s = standIn((window) => 1_200 + Math.min(0.7 * window, 500));
  try {
    await wholePage(s.page, "003-settles.png");
    assert.deepEqual(s.shots, [{ fullPage: false, window: 1_700, content: 1_700 }]);
    assert.deepEqual(s.window(), { width: 1280, height: 800 });
  } finally {
    s.end();
  }
});

test("a part that still grows with the window after three sizes is taken with fullPage, never cut short, and says so", async () => {
  // A picture at 70vh with nothing to stop it, under 600 px of other parts.
  const s = standIn((window) => 600 + 0.7 * window);
  try {
    await wholePage(s.page, "004-grows.png");
    assert.equal(s.sizes.length, 4, "three sizes, then the window back");
    assert.deepEqual(s.shots, [{ fullPage: true, window: 800, content: 1_160 }], "no window shot that cuts the page, and fullPage from the window as it was");
    assert.deepEqual(s.scroll(), [0, 240]);
    assert.equal(s.said.length, 1);
    assert.match(s.said[0]!, /^e2e shot 004-grows\.png: /);
  } finally {
    s.end();
  }
});

test("a page that grows past TALLEST_WINDOW as the window grows never gets a window taller than it, and is taken with fullPage", async () => {
  const s = standIn((window) => 10_000 + 0.7 * window);
  try {
    await wholePage(s.page, "005-past.png");
    assert.ok(Math.max(...s.sizes) <= TALLEST_WINDOW, `windows of ${s.sizes.join(", ")} px`);
    assert.deepEqual(s.shots, [{ fullPage: true, window: 800, content: 10_560 }]);
    assert.equal(s.said.length, 1);
  } finally {
    s.end();
  }
});

test("a page taller than TALLEST_WINDOW from the start is taken with fullPage, the window never sized", async () => {
  const s = standIn(() => TALLEST_WINDOW + 1);
  try {
    await wholePage(s.page, "006-tallest.png");
    assert.deepEqual(s.sizes, []);
    assert.deepEqual(s.shots, [{ fullPage: true, window: 800, content: TALLEST_WINDOW + 1 }]);
  } finally {
    s.end();
  }
});

test("a page that closes during the shot keeps the error that says so, not the one its window's restore meets", async () => {
  const s = standIn(() => 2_000, { closes: true });
  try {
    await assert.rejects(wholePage(s.page, "007-closed.png"), /^Error: page\.screenshot: Target page/);
  } finally {
    s.end();
  }
});
