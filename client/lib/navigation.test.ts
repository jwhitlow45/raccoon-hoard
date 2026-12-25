import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import fc from "fast-check";
import type * as Navigation from "./navigation.ts";

/**
 * The lines open on a page as steps of the browser's history
 * (lib/navigation.ts), against a stand-in for that history. As in a
 * browser, it goes back a moment after it is asked to, and tells of it then.
 */

type State = { came?: boolean; over?: number; lines?: string[] } | null;

let entries: State[] = [];
let at = 0;
let told: (() => void) | null = null;
/** How far each `go()` still out will move. */
let asked: number[] = [];
const globals = globalThis as unknown as Record<string, unknown>;

/** The browser goes where it was asked to, and where that led it to be asked to. */
function settle(): void {
  while (asked.length > 0) {
    const to = at + asked.shift()!;
    if (to < 0 || to >= entries.length) continue;
    at = to;
    told?.();
  }
}

/** The page's module as a page load runs it, at the first of its entries, with one of another page before it. */
let loads = 0;
async function load(lines?: string[]): Promise<typeof Navigation> {
  entries = [{ came: false }, { came: true, ...(lines === undefined ? {} : { lines }) }];
  [at, asked] = [1, []];
  return (await import(`./navigation.ts?load=${loads++}`)) as typeof Navigation;
}

beforeEach(() => {
  globals.window = { addEventListener: (_: string, listener: () => void) => void (told = listener), removeEventListener: () => void (told = null) };
  globals.location = { pathname: "/account", search: "" };
  const copy = (state: State) => JSON.parse(JSON.stringify(state)) as State;
  globals.history = {
    get state() {
      return entries[at] ?? null;
    },
    pushState: (state: State) => void (entries = [...entries.slice(0, ++at), copy(state)]),
    replaceState: (state: State) => void (entries[at] = copy(state)),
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
