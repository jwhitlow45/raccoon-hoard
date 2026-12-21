import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { MatchRow } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { createTitle, MATCH_DELAY_MS, PageMenu, rememberType, startingType } from "./pageMenu.ts";

/*
 * The page menu (docs/design/m3-pages.md, section 5.7): each letter asks
 * 150 ms later and cancels the ask before it, the create row shows unless
 * the route found a page by the text's whole key, Enter acts only on rows
 * that answer the text typed, and the create row's type starts at the type
 * made last on this device, else Person.
 */

const row = (title: string, extra: Partial<MatchRow> = {}): MatchRow => ({ id: `id-${title}`, title, type: "person", status: null, name: null, text: title, cover: null, ...extra });

/** A menu on a fake clock and a fake match route, which answers each ask when the test says. */
function harness(opts: { canCreate?: boolean; online?: boolean; types?: PageType[] } = {}) {
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  let now = 0;
  const asks: Array<{ q: string; types: readonly PageType[] | undefined; signal: AbortSignal; answer: (rows: MatchRow[], exact?: boolean) => void; fail: () => void }> = [];
  let online = opts.online ?? true;
  const menu = new PageMenu({
    campaignId: "c",
    match: (q, types, signal) =>
      new Promise((resolve, reject) => {
        asks.push({ q, types, signal, answer: (pages, exact = false) => resolve({ pages, exact }), fail: () => reject(new Error("no answer")) });
      }),
    types: opts.types,
    canCreate: opts.canCreate ?? true,
    online: () => online,
    schedule: (run, ms) => {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const timer of timers) if (timer.live && timer.at <= now) {
      timer.live = false;
      timer.run();
    }
  };
  return { menu, asks, advance, setOnline: (on: boolean) => (online = on) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

// Node's own localStorage warns when read without a file, so each test sets the device's storage itself.
Object.defineProperty(globalThis, "localStorage", { value: undefined, writable: true, configurable: true });

afterEach(() => {
  (globalThis as { localStorage?: unknown }).localStorage = undefined;
});

test("each letter asks 150 ms later, the ask before it canceled, and only the newest answer shows", async () => {
  const { menu, asks, advance } = harness();
  menu.ask("M");
  advance(MATCH_DELAY_MS - 1);
  assert.equal(asks.length, 0, "not before 150 ms");
  menu.ask("Mi");
  advance(MATCH_DELAY_MS);
  assert.deepEqual(asks.map((a) => a.q), ["Mi"], "the first letter's ask never went");
  menu.ask("Mir");
  assert.equal(asks[0]!.signal.aborted, true, "a newer letter cancels the ask out");
  asks[0]!.answer([row("Mila")]);
  await settle();
  assert.deepEqual(menu.get().rows, [], "a canceled ask's answer changes nothing");
  advance(MATCH_DELAY_MS);
  asks[1]!.answer([row("Mira Vell")]);
  await settle();
  assert.equal(menu.get().status, "ready");
  assert.deepEqual(menu.get().rows.map((r) => r.title), ["Mira Vell"]);
  assert.equal(menu.get().create, "Mir");
});

test("the create row shows unless the route found a page by the text's whole key, whatever the rows show (M3E-ASTRA-06)", async () => {
  assert.equal(createTitle("mira  VELL", true), null);
  assert.equal(createTitle("Vell", true), null, "a later word of a title is one of its keys too (section 5.7)");
  assert.equal(createTitle("Vell", false), "Vell");
  assert.equal(createTitle("  Mira‏ ", false), "Mira", "trimmed and cleaned as a title is");
  assert.equal(createTitle("", false), null);
  assert.equal(createTitle("'''", false), null, "no letter or digit gives no key, so no page");
  assert.equal(createTitle("x".repeat(81), false), null, "past a title's 80 characters");
  // "Mira" is the Other name of Mira Vell, whose title matches too, so the row names no Other name.
  const { menu, asks, advance } = harness();
  menu.ask("Mira");
  advance(MATCH_DELAY_MS);
  asks[0]!.answer([row("Mira Vell")], true);
  await settle();
  assert.equal(menu.get().create, null);
  assert.equal(menu.size(), 1);
});

test("Enter acts only on rows that answer the text typed: while the next answer waits it waits for it, and typing on or a closed menu drops it (B5-OPUS-05)", async () => {
  const { menu, asks, advance } = harness();
  menu.ask("Mi");
  advance(MATCH_DELAY_MS);
  asks[0]!.answer([row("Mila")]);
  await settle();
  assert.deepEqual(menu.current(), { kind: "page", row: row("Mila") });
  menu.ask("Mir");
  assert.equal(menu.current(), null, "Mila answers Mi, not Mir");
  const picked = menu.pick();
  advance(MATCH_DELAY_MS);
  asks[1]!.answer([row("Mira Vell")]);
  assert.deepEqual(await picked, { kind: "page", row: row("Mira Vell") });
  menu.ask("Mira");
  const dropped = menu.pick();
  menu.ask("Mira V");
  assert.equal(await dropped, null, "the text changed before its answer");
  const ended = menu.pick();
  menu.end();
  assert.equal(await ended, null);
});

test("text with no letters lists the recent pages, offline says so without asking, and a reader who makes nothing gets no create row", async () => {
  const { menu, asks, advance, setOnline } = harness({ canCreate: false });
  menu.ask("");
  advance(MATCH_DELAY_MS);
  asks[0]!.answer([row("Saltmere"), row("Mira Vell")]);
  await settle();
  assert.equal(menu.get().recent, true);
  menu.ask("Corin");
  advance(MATCH_DELAY_MS);
  asks[1]!.answer([]);
  await settle();
  assert.equal(menu.get().recent, false);
  assert.equal(menu.get().create, null, "a Viewer makes no page");
  setOnline(false);
  menu.ask("Cori");
  advance(MATCH_DELAY_MS);
  assert.equal(asks.length, 2, "offline asks nothing");
  assert.equal(menu.get().status, "offline");
});

test("a failed ask says so, and the keys move through the matches and the create row, around the ends", async () => {
  const { menu, asks, advance } = harness();
  menu.ask("Mi");
  advance(MATCH_DELAY_MS);
  asks[0]!.fail();
  await settle();
  assert.equal(menu.get().status, "failed");
  menu.ask("Mira");
  advance(MATCH_DELAY_MS);
  asks[1]!.answer([row("Mira Vell"), row("Mirabel")]);
  await settle();
  assert.equal(menu.size(), 3);
  assert.deepEqual(menu.current(), { kind: "page", row: row("Mira Vell") });
  menu.move(-1);
  assert.deepEqual(menu.current(), { kind: "create", title: "Mira", type: "person" });
  menu.move(1);
  assert.equal(menu.current()?.kind, "page");
  menu.end();
  menu.ask("Mirab");
  advance(MATCH_DELAY_MS);
  assert.equal(asks.length, 2, "an ended menu asks nothing");
});

test("a pages field's menu asks for its types, and its create row starts at the last type made here when the field takes it", async () => {
  const kept = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  assert.equal(startingType(), "person", "Person on a device that made none");
  rememberType("faction");
  assert.equal(startingType(), "faction");
  assert.equal(startingType(["person", "character"]), "person", "a field's first type when it does not take the last one made");
  rememberType("character");
  const { menu, asks, advance } = harness({ types: ["person", "character"] });
  assert.equal(menu.get().type, "character");
  menu.ask("Corin");
  advance(MATCH_DELAY_MS);
  assert.deepEqual(asks[0]!.types, ["person", "character"]);
  // No storage reads as a device that made nothing.
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => {
      throw new Error("denied");
    },
  };
  assert.equal(startingType(), "person");
});

test("while an answer waits no create row shows, and a clicked row acts only once the answer to the text typed still holds it (M3E-ASTRA-09)", async () => {
  const { menu, asks, advance } = harness();
  menu.ask("Mira Vel");
  advance(MATCH_DELAY_MS);
  asks[0]!.answer([row("Mira Vell"), row("Mirabel")]);
  await settle();
  assert.equal(menu.get().create, "Mira Vel");
  menu.ask("Mira Vell");
  assert.equal(menu.get().create, null, "only the answer says whether a page has this name");
  assert.equal(menu.size(), 2);
  const stillThere = menu.confirm({ kind: "page", row: row("Mira Vell") });
  const gone = menu.confirm({ kind: "page", row: row("Mirabel") });
  const staleCreate = menu.confirm({ kind: "create", title: "Mira Vel", type: "person" });
  advance(MATCH_DELAY_MS);
  asks[1]!.answer([row("Mira Vell")], true);
  assert.deepEqual(await stillThere, { kind: "page", row: row("Mira Vell") });
  assert.equal(await gone, null, "the answer no longer holds it");
  assert.equal(await staleCreate, null, "a page has the name, so no page is made");
  assert.equal(menu.get().create, null);
});

test("a dropped choice and a closed menu act on nothing, and offline offers no create row (M3E-ASTRA-08, B5-OPUS-18)", async () => {
  const { menu, asks, advance, setOnline } = harness();
  menu.ask("Cor");
  advance(MATCH_DELAY_MS);
  asks[0]!.answer([]);
  await settle();
  menu.ask("Cori");
  const enter = menu.pick();
  const click = menu.confirm({ kind: "page", row: row("Corin") });
  menu.drop();
  assert.equal(await enter, null);
  assert.equal(await click, null);
  advance(MATCH_DELAY_MS);
  asks[1]!.answer([row("Corin")]);
  await settle();
  assert.deepEqual(menu.current(), { kind: "page", row: row("Corin") }, "the menu itself goes on");
  setOnline(false);
  menu.ask("Corin A");
  assert.equal(menu.get().create, null);
  assert.equal(menu.size(), 0, "nothing for the keys, as the list shows nothing");
});

test("an interaction is taken once by its first action, and closing, opening again, a changed text and the menu's end each start another (M3E-SEC-06, M3E-ASTRA-11)", async () => {
  const { menu, asks, advance } = harness();
  menu.ask("Mira");
  const first = menu.turn();
  const second = menu.turn();
  assert.equal(menu.take(first), true, "the first action acts");
  assert.equal(menu.take(second), false, "a second one started in the same interaction does not");
  const now = menu.turn();
  menu.ask("Mira");
  assert.equal(menu.take(now), true, "the same text asked again is the same interaction");
  const typed = menu.turn();
  menu.ask("Mira V");
  assert.equal(menu.take(typed), false, "a changed text ends it");
  const closed = menu.turn();
  menu.drop();
  assert.equal(menu.take(closed), false, "closing or opening the field ends it");
  // Two Enters while one answer waits: both rows come, and one acts.
  const acted: string[] = [];
  const enter = () => {
    const turn = menu.turn();
    void menu.pick().then((current) => current?.kind === "page" && menu.take(turn) && acted.push(current.row.title));
  };
  enter();
  enter();
  advance(MATCH_DELAY_MS);
  asks.at(-1)?.answer([row("Mira Vell")]);
  await settle();
  assert.deepEqual(acted, ["Mira Vell"]);
  const ending = menu.turn();
  menu.end();
  assert.equal(menu.take(ending), false, "an ended menu takes nothing");
  assert.equal(menu.take(menu.turn()), false, "nor an action begun after its end");
});
