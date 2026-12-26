import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { DEVELOPMENT_IMAGE_DIR } from "../server/config.ts";
import type { Page } from "playwright-core";

// The harness stops at import without a database and a port. These tests
// reach neither, so any will do, and the import waits until they are set.
process.env.DATABASE_URL ||= "postgres://hoard@127.0.0.1:1/unused";
process.env.E2E_PORT ||= "1";
const { newImageDir, ROOT, serverErrorLines, serverEnv, startServer, TALLEST_WINDOW, wholePage } = await import("./harness.ts");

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

test("the tests' server never starts on a port where another one answers, whose build the tests would run against", async () => {
  const other = createServer((_req, res) => void res.end("ok"));
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const { port } = other.address() as AddressInfo;
  try {
    await assert.rejects(startServer({ port, databaseUrl: process.env.DATABASE_URL! }), new RegExp(`^Error: Port ${port} is another server's`));
  } finally {
    other.close();
  }
});

/*
 * A browser test that fails prints the error lines its servers logged
 * while it ran, so a route's 500 behind a page that only waited is in the
 * failure's report.
 */

test("a server's error lines are its whole log lines at error or above, from where the last test's ended", () => {
  const info = JSON.stringify({ level: 30, msg: "incoming request" });
  const warn = JSON.stringify({ level: 40, msg: "no database connection free" });
  const failed = JSON.stringify({ level: 50, msg: "request failed", err: { message: "boom" } });
  const fatal = JSON.stringify({ level: 60, msg: "server stopped" });
  const out = `${info}\n${failed}\nnot a log line\n${warn}\nnull\n${fatal}\n{"level":50,"msg":"half`;
  const first = serverErrorLines(out, 0);
  assert.deepEqual(first.errors, [failed, fatal], "a partly written line waits for its end");
  assert.equal(first.end, out.lastIndexOf("\n") + 1);
  assert.deepEqual(serverErrorLines(out, first.end), { errors: [], end: first.end });
  const more = `${out}", "x": 1}\n`;
  assert.deepEqual(serverErrorLines(more, first.end).errors, ['{"level":50,"msg":"half", "x": 1}']);
  assert.deepEqual(serverErrorLines(out, out.indexOf(warn)).errors, [fatal], "lines before `from` were an earlier test's");
});

test("a test that fails prints its servers' error lines under its result, a server it stopped included, and one that passes prints none", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hoard-harness-"));
  try {
    const file = path.join(dir, "report.test.ts");
    writeFileSync(
      file,
      `import { after, describe, test } from "node:test";
import { watchOutput } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "e2e", "harness.ts")).href)};
let out = "";
let gone = "";
const line = (msg: string) => JSON.stringify({ level: 50, msg }) + "\\n";
watchOutput(() => out);
const stop = watchOutput(() => gone);
test("passes", () => void (out += line("route failed in a test that passed")));
test("fails", () => {
  out += line("request failed");
  throw new Error("the page never showed it");
});
test("stops its server and then fails", () => {
  gone += line("failed before its stop");
  stop();
  throw new Error("the page never showed it either");
});
test("fails after the stop", () => {
  gone += line("written after the stop was reported");
  throw new Error("nor this");
});
let torn = "";
const stopTorn = watchOutput(() => torn);
describe("a suite whose server stops in its after()", () => {
  test("passes", () => undefined);
  after(() => {
    torn += line("written as its suite ended");
    stopTorn();
  });
});
describe("the next suite", () => {
  test("fails", () => {
    throw new Error("unrelated");
  });
});
`,
    );
    // A run of its own, not a part of this one, which Node reads from NODE_TEST_CONTEXT.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["--test", "--test-reporter=spec", file], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
    const said = run.stdout + run.stderr;
    assert.equal(run.status, 1, said);
    assert.match(said, /server: \{"level":50,"msg":"request failed"\}/);
    assert.doesNotMatch(said, /route failed in a test that passed/);
    assert.match(said, /server: \{"level":50,"msg":"failed before its stop"\}/, "a server stopped inside the test still reports");
    assert.doesNotMatch(said, /written after the stop was reported/, "and is dropped once it has");
    assert.doesNotMatch(said, /written as its suite ended/, "a server stopped in a suite's after() never shows under the next suite's failure");
    assert.match(said, /unrelated/, "the next suite's test ran and failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  g.IntersectionObserver = class {
    readonly #run: () => void;
    constructor(run: () => void) {
      this.#run = run;
    }
    observe() {
      setImmediate(this.#run);
    }
    disconnect() {}
  };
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
    for (const key of ["document", "scrollX", "scrollY", "scrollTo", "IntersectionObserver"]) delete g[key];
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
