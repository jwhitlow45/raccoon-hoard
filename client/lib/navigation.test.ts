import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import fc from "fast-check";
import type * as Navigation from "./navigation.ts";

/**
 * The lines open on a page and the sheets over it as steps of the browser's history
 * (lib/navigation.ts), against a stand-in for that history. As in a
 * browser, it goes back a moment after it is asked to, and tells of it then.
 */

type State = { came?: boolean; over?: number; lines?: string[]; sheet?: true } | null;

let entries: State[] = [];
/** The address of each entry that the page gave one, the page's own first address on every other. */
let paths: string[] = [];
let at = 0;
let told: ((event: unknown) => void) | null = null;
const event = { stopImmediatePropagation: () => {} };
/** How far each `go()` still out will move. */
let asked: number[] = [];
const globals = globalThis as unknown as Record<string, unknown>;

/** The browser goes where it was asked to, and where that led it to be asked to. */
function settle(): void {
  while (asked.length > 0) {
    const to = at + asked.shift()!;
    if (to < 0 || to >= entries.length) continue;
    at = to;
    told?.(event);
  }
}

/** The page's module as a page load runs it, at the first of its entries, with one of another page before it. */
let loads = 0;
async function load(lines?: string[]): Promise<typeof Navigation> {
  entries = [{ came: false }, { came: true, ...(lines === undefined ? {} : { lines }) }];
  [at, asked, paths] = [1, [], []];
  return (await import(`./navigation.ts?load=${loads++}`)) as typeof Navigation;
}

beforeEach(() => {
  globals.window = { addEventListener: (_: string, listener: (event: unknown) => void) => void (told = listener), removeEventListener: () => void (told = null) };
  globals.location = {
    get pathname() {
      return paths[at] ?? "/account";
    },
    search: "",
  };
  const copy = (state: State) => JSON.parse(JSON.stringify(state)) as State;
  globals.history = {
    get state() {
      return entries[at] ?? null;
    },
    pushState: (state: State, _: string, path = location.pathname) => {
      entries = [...entries.slice(0, ++at), copy(state)];
      paths[at] = path;
    },
    replaceState: (state: State, _: string, path = location.pathname) => {
      entries[at] = copy(state);
      paths[at] = path;
    },
    go: (by: number) => void asked.push(by),
    back: () => void asked.push(-1),
  };
});

const linesOf = (state: State) => (state?.lines ?? []).join(" ");

test("Forward opens a line shut by hand again, and Back shuts it", async () => {
  const page = await load();
  page.subscribe(() => undefined);
  page.toggleLine("email");
  page.toggleLine("password");
  page.toggleLine("email");
  assert.deepEqual(page.openLines(), ["password"], "at once, before the browser has gone back");
  settle();
  assert.deepEqual([page.openLines(), at], [["password"], 2]);
  asked.push(1);
  settle();
  assert.deepEqual(page.openLines(), ["email", "password"]);
  asked.push(-1);
  settle();
  assert.deepEqual(page.openLines(), ["password"]);
  asked.push(-1);
  settle();
  assert.deepEqual([page.openLines(), at], [[], 1]);
});

test("a link to the page on show leaves its lines open, and Back shuts them one by one", async () => {
  const page = await load();
  page.subscribe(() => undefined);
  page.toggleLine("email");
  page.toggleLine("password");
  page.navigate("/account");
  assert.deepEqual([page.openLines(), at], [["email", "password"], 3], "no entry of its own");
  asked.push(-1);
  settle();
  assert.deepEqual([page.openLines(), at], [["email"], 2]);
  page.navigate("/account", { line: "sso" });
  assert.deepEqual(page.openLines(), ["sso"], "a line that is named stands open alone");
  page.navigate("/campaigns");
  assert.deepEqual(page.openLines(), [], "another page has none of them");
});

test("whatever is opened and shut, by hand, by Back and by Forward, no two neighboring steps show the same lines, and the page shows what was asked for", async () => {
  const lines = ["email", "name", "password", "sso"];
  const does = fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...lines) }, fc.constantFrom("settles", "back", "forward"));
  await fc.assert(
    fc.asyncProperty(fc.constantFrom<string[] | undefined>(undefined, ["sso"]), fc.array(does, { maxLength: 24 }), async (first, steps) => {
      const page = await load(first);
      page.subscribe(() => undefined);
      let open = new Set<string>(first);
      for (const step of steps) {
        if (lines.includes(step)) {
          page.toggleLine(step);
          if (!open.delete(step)) open.add(step);
          assert.deepEqual(new Set(page.openLines()), open, "at once");
          continue;
        }
        settle();
        assert.deepEqual(new Set(page.openLines()), open, "once the browser is there");
        // Back from the page's first entry would leave it.
        if (step === "forward" || (step === "back" && at > 1)) {
          asked.push(step === "back" ? -1 : 1);
          settle();
          open = new Set(page.openLines());
        }
      }
      settle();
      const shown = entries.slice(1).map((state) => linesOf(state).split(" ").sort().join(" "));
      assert.ok(shown.every((view, i) => view !== shown[i - 1]), JSON.stringify(shown));
      assert.deepEqual(entries.slice(1).map((state) => state?.over ?? 0), entries.slice(1).map((_, i) => i), "each knows how many of the page's are under it");
    }),
    { numRuns: 500 },
  );
});

/** A sheet as a component has one: open until its own `shut`, or Back, closes it. */
function sheetOn(page: typeof Navigation) {
  const sheet = { open: true, shut: () => {} };
  const closed = page.sheetOpened(() => sheet.shut());
  sheet.shut = () => {
    sheet.open = false;
    closed();
  };
  return sheet;
}

test("Back shuts the sheet opened last and stays on the page, and a sheet shut by hand leaves nothing for Back", async () => {
  const page = await load(["email"]);
  page.subscribe(() => undefined);
  const [under, over] = [sheetOn(page), sheetOn(page)];
  assert.equal(at, 2, "one step for both");
  asked.push(-1);
  settle();
  assert.deepEqual([under.open, over.open, at], [true, false, 2], "with a step for the one that is left");
  under.shut();
  settle();
  assert.deepEqual([at, page.openLines(), entries[at]?.sheet], [1, ["email"], undefined]);
});

test("a sheet that only goes back a step of its own is there for the next Back", async () => {
  const page = await load();
  page.subscribe(() => undefined);
  let asks = 0;
  const closed = page.sheetOpened(() => {
    if (++asks === 2) closed();
  });
  for (const times of [1, 2]) {
    asked.push(-1);
    settle();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([asks, at], [times, times === 1 ? 2 : 1]);
  }
});

test("Forward onto a shut sheet's step goes back at once, so the next Back leaves the page (MFL-SOL-04)", async () => {
  const page = await load(["email"]);
  page.subscribe(() => undefined);
  sheetOn(page).shut();
  settle();
  asked.push(1);
  settle();
  assert.deepEqual([at, page.openLines()], [1, ["email"]]);
  asked.push(-1);
  settle();
  assert.equal(at, 0);
});

test("a page opened from a sheet takes the place of the sheet's step, and a link to the page on show doesn't", async () => {
  const page = await load();
  page.subscribe(() => undefined);
  const sheet = sheetOn(page);
  page.navigate("/account");
  assert.deepEqual([at, entries[at]?.sheet], [2, true]);
  page.navigate("/campaigns");
  sheet.shut();
  settle();
  assert.deepEqual([at, entries.length, entries[at]], [2, 3, { came: true }]);
  page.goBack("/campaigns");
  settle();
  assert.equal(at, 1, "one step back is the page the sheet was over");
});

test("a page that replaces one with a sheet open takes the place of both its steps, so one step back leaves it (MEMBERS-FIRST-OPUS-4)", async () => {
  // Where the session ends by itself, and by Sign out, which knows better where to go and says so after.
  for (const then of [null, "/signin"]) {
    const page = await load(["email"]);
    page.subscribe(() => undefined);
    const sheet = sheetOn(page);
    page.navigate("/signin?next=%2Faccount", { replace: true });
    const now = then ?? location.pathname;
    assert.equal(location.pathname, "/signin?next=%2Faccount", "at once, so the page that was left isn't drawn again");
    sheet.shut();
    if (then !== null) page.navigate(then, { replace: true });
    settle();
    assert.deepEqual([at, location.pathname, entries[at]?.over, page.openLines()], [1, now, 0, []]);
    asked.push(1);
    settle();
    assert.deepEqual([at, location.pathname], [1, now], "Forward finds neither the sheet nor its page");
    asked.push(-1);
    settle();
    assert.equal(at, 0);
  }
});

test("a page that replaces one with lines open takes the place of their steps too, under a sheet or not (MFL-SOL-09)", async () => {
  for (const lines of [["invite"], ["email", "password"]]) {
    for (const under of [true, false]) {
      const page = await load();
      page.subscribe(() => undefined);
      for (const line of lines) page.toggleLine(line);
      const sheet = under ? sheetOn(page) : null;
      page.navigate("/campaigns", { replace: true });
      assert.equal(location.pathname, "/campaigns");
      sheet?.shut();
      settle();
      assert.deepEqual([at, location.pathname, entries[at]?.over, page.openLines()], [1, "/campaigns", 0, []]);
      asked.push(1);
      settle();
      assert.deepEqual([at, location.pathname, page.openLines()], [1, "/campaigns", []], "Forward finds none of them");
      asked.push(-1);
      settle();
      assert.equal(at, 0, "and one step back leaves it");
    }
  }
});

test("where the page is asked to go while a sheet's step is still being taken back, it goes once that is done, and one step back is the page it left", async () => {
  for (const go of ["navigate", "goBack"] as const) {
    const page = await load();
    page.subscribe(() => undefined);
    sheetOn(page).shut();
    page[go]("/campaigns");
    assert.deepEqual([at, asked], [2, [-1]], "only the sheet's own step is under way");
    settle();
    if (go === "navigate") assert.deepEqual([at, entries.length, entries[at], entries[1]?.sheet], [2, 3, { came: true }, undefined]);
    else assert.equal(at, 0, "the page before this one");
  }
});

test("a page loaded again with a sheet open goes to its own step by name, and stays where the browser can't or won't", async () => {
  const again = async (navigation?: object) => {
    const page = await load();
    entries = [{ came: false }, { came: true }, { came: true, over: 1, lines: ["email"], sheet: true }];
    at = 2;
    (globals.window as Record<string, unknown>).navigation = navigation;
    page.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { page, at, now: entries[at] };
  };
  const names = (url: string, traverseTo: (key: string) => { finished: Promise<unknown> }) => ({ currentEntry: { index: 2, url: "/account" }, entries: () => ["/campaigns", url, "/account"].map((of, i) => ({ key: `k${i}`, url: of })), traverseTo });
  const goes = (key: string) => {
    at = Number(key.slice(1));
    told?.(event);
    return { finished: Promise.resolve() };
  };
  const refuses = () => ({ finished: Promise.reject(new Error("InvalidStateError")) });

  const went = await again(names("/account", goes));
  assert.deepEqual([went.at, went.now?.lines, went.now?.over], [1, ["email"], 0]);
  assert.deepEqual(await again(names("/account", refuses)).then(({ at, now }) => [at, now]), [2, { came: true, over: 0, lines: ["email"] }], "it stood on the page's own step all along");
  assert.deepEqual(await again().then(({ at, now }) => [at, now]), [2, { came: true, over: 1, lines: ["email"] }]);
  assert.deepEqual(await again(names("/campaigns", goes)).then(({ at, now }) => [at, now]), [2, { came: true, over: 1, lines: ["email"] }], "the step under it is another page");
});

test("a page that loads again is asked for no step back as the sheet that asked for it goes, and takes one if it never does", async () => {
  const page = await load();
  const done: string[] = [];
  globals.location = { pathname: "/account", search: "", reload: () => void done.push("reload") };
  (globals.window as { stop?: () => void }).stop = () => void done.push("stop");
  page.subscribe(() => undefined);
  const closed = page.sheetOpened(() => undefined);
  page.reloadPage();
  closed();
  assert.deepEqual([done, asked], [["reload"], []], "the step would be taken in place of the reload");
  assert.equal(entries[at]?.sheet, true, "which the page loaded again takes back");
  page.stopReload();
  settle();
  assert.deepEqual([done, at, entries[at]?.sheet], [["reload", "stop"], 1, undefined]);
});

test("whatever is opened and shut over lines, a Back with a sheet open shuts it and nothing else, and no step is left for a sheet shut by hand", async () => {
  const does = fc.oneof({ weight: 3, arbitrary: fc.constant("sheet") }, fc.constantFrom("email", "name", "settles", "back", "forward"));
  await fc.assert(
    fc.asyncProperty(fc.array(does, { maxLength: 24 }), async (steps) => {
      const page = await load();
      page.subscribe(() => undefined);
      let sheet: ReturnType<typeof sheetOn> | null = null;
      for (const step of steps) {
        if (step === "sheet") {
          if (sheet === null) sheet = sheetOn(page);
          else {
            sheet.shut();
            sheet = null;
          }
          continue;
        }
        // A sheet lies over the page's lines.
        if ((step === "email" || step === "name") && sheet === null) {
          page.toggleLine(step);
          continue;
        }
        settle();
        const lines = [...page.openLines()];
        assert.equal(entries[at]?.sheet === true, sheet !== null, "a sheet's step is on show only while one is open");
        if (step === "back" && at > 1) {
          asked.push(-1);
          settle();
          if (sheet !== null) {
            assert.deepEqual([sheet.open, page.openLines()], [false, lines]);
            sheet = null;
          }
        } else if (step === "forward" && sheet === null) {
          asked.push(1);
          settle();
        }
      }
      settle();
      assert.deepEqual(entries.slice(1).map((state) => state?.over ?? 0), entries.slice(1).map((_, i) => i), "each knows how many of the page's are under it");
    }),
    { numRuns: 500 },
  );
});
