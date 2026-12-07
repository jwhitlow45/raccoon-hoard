import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { EMPTY_BODY, matchKey, type Page, type PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import { initialPage, NAMES_MAX, namesLocked, namesOf, nextToSend, reducePage, requestOf, type Op, type Outcome, type PageEvent, type PageState, type Request } from "./pageState.ts";
import { PAGE_WORDS } from "./pageWords.ts";

/*
 * Other names across writers (docs/design/m4-audiences.md, section 5.8,
 * M4-NAMES-BASE): a two-device model test. Two page screens of one page,
 * each the page's reducer as pageStore.ts runs it, add and remove Other
 * names, some under one key in two spellings, against a fake server that
 * takes a names write as the route does: over a stored list equal to its
 * base, as nothing when it equals the sent list, and otherwise
 * `409 names_changed` with the stored list. A third writer changes the list
 * at any step, requests are answered in any order, answers are lost after
 * the server stored the write or the request never arrives, and each
 * screen keeps a copy on the device or not and reads again. Named
 * invariants:
 *
 * - **No silent loss**: every list a screen's write stores differs from the
 *   list before it only in names whose key that screen's person added or
 *   removed, so no write takes away or brings back another writer's name.
 * - **A base with every list**: every names write carries its base, both
 *   within the bound.
 * - **One merge, then words**: a screen merges onto another writer's list
 *   once, and a second refusal in a row shows the stored list with words,
 *   so no screen sends a third write of one list.
 * - **Settles**: once the person stops and every request is answered, each
 *   screen's next read shows the stored list, with nothing left to send.
 */

const PAGE_ID = "6c1f8a2e-9b3d-4e7f-8a1c-2d3e4f5a6b7c";
/** Names of three keys each, in two spellings, so a merge meets a name the list holds under another spelling. */
const NAMES = ["Ash", "ash", "Vell", "VELL", "Mira", "mira", "Corin", "Bree", "Dov", "Ilse", "Tam", "Wren"];

type How = "ok" | "lost" | "dropped";

class Server {
  names: string[] = [];
  version = 0;

  page(): Page {
    return {
      id: PAGE_ID,
      type: "person",
      title: "Saltmere",
      audience: { kind: "dms", readers: [] },
      fields: this.names.length === 0 ? {} : { [OTHER_NAMES]: [...this.names] },
      body: EMPTY_BODY,
      bodyRev: 0,
      links: {},
      updatedAt: `v${this.version}`,
      canEdit: true,
      trashed: false,
      trash: null,
    };
  }

  /** The route's rule. Answers the outcome, and the list before and after when the write stored one. */
  write(body: PropertiesInput): { outcome: Outcome; stored: { before: string[]; after: string[] } | null } {
    if (body.otherNames !== undefined) {
      // A base with every list.
      assert.ok(body.otherNamesBase !== undefined, "Other names went without their base");
      assert.ok(body.otherNames.length <= NAMES_MAX && body.otherNamesBase.length <= NAMES_MAX, "a list past the bound went");
      const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
      if (!same(this.names, body.otherNamesBase) && !same(this.names, body.otherNames)) {
        return { outcome: { error: new ApiError(409, "names_changed", null, { names: [...this.names] }) }, stored: null };
      }
    }
    const before = [...this.names];
    if (body.otherNames !== undefined) this.names = [...body.otherNames];
    this.version++;
    const page = this.page();
    return { outcome: { properties: { id: page.id, type: page.type, title: page.title, fields: page.fields, updatedAt: page.updatedAt }, links: {} }, stored: { before, after: [...this.names] } };
  }
}

class Screen {
  state: PageState = initialPage({ role: "dm", archived: false });
  out: { op: Op; request: Request } | null = null;
  /** Each key this screen's person added or removed. */
  readonly touched = new Set<string>();
  /** Refusals for another writer's list in a row, not counting one that met this screen's own stored list. */
  refusals = 0;

  readonly server: Server;
  readonly name: string;

  constructor(server: Server, name: string) {
    this.server = server;
    this.name = name;
  }

  dispatch(event: PageEvent): void {
    this.state = reducePage(this.state, event);
  }

  add(name: string): void {
    const s = this.state;
    if (s.view !== "ready" || namesLocked(s) || s.nameDraft !== null || namesOf(s).length >= NAMES_MAX) return;
    if (s.names === null) this.refusals = 0;
    this.dispatch({ type: "openName" });
    this.dispatch({ type: "typeName", value: name });
    this.dispatch({ type: "submitName" });
    // A name the panel refused stays typed: it goes, as the person would clear it.
    if (this.state.nameDraft !== null && !this.state.nameDraft.submitted) this.dispatch({ type: "dropName" });
    this.touched.add(matchKey(name));
  }

  remove(at: number): void {
    const s = this.state;
    const shown = namesOf(s);
    if (s.view !== "ready" || namesLocked(s) || shown.length === 0) return;
    if (s.names === null) this.refusals = 0;
    const name = shown[at % shown.length]!;
    this.dispatch({ type: "removeName", name });
    this.touched.add(matchKey(name));
  }

  send(): void {
    if (this.out !== null) return;
    const op = nextToSend(this.state);
    if (op === null) return;
    const request = requestOf(this.state, op);
    if (request === null) {
      this.dispatch({ type: "skip", id: op.id });
      return;
    }
    this.dispatch({ type: "sending", id: op.id });
    this.out = { op, request };
  }

  deliver(how: How): void {
    const out = this.out;
    if (out === null) return;
    this.out = null;
    const lost: Outcome = { error: new ApiError(0, "network", null) };
    if (out.request.kind === "read") {
      this.dispatch({ type: "answer", id: out.op.id, outcome: how === "ok" ? { page: this.server.page() } : lost });
      return;
    }
    assert.equal(out.request.kind, "write", "only properties and reads go in this model");
    if (out.request.kind !== "write") return;
    if (how === "dropped") {
      this.dispatch({ type: "answer", id: out.op.id, outcome: lost });
      return;
    }
    const before = this.state;
    const { outcome, stored } = this.server.write(out.request.body);
    if (stored !== null) this.#noSilentLoss(stored.before, stored.after);
    this.dispatch({ type: "answer", id: out.op.id, outcome: how === "ok" ? outcome : lost });
    // Only an answer the screen hears counts: a refusal lost on its way is no refusal to it.
    if (how !== "ok") return;
    if ("error" in outcome && outcome.error instanceof ApiError && outcome.error.code === "names_changed") {
      const now = JSON.stringify(this.server.names);
      if (before.namesMaybe.some((list) => JSON.stringify(list) === now)) return;
      this.refusals++;
      // One merge, then words.
      assert.ok(this.refusals <= 2, `${this.name} sent a third write of one list after two refusals`);
      if (before.namesMerged && before.names !== null) {
        assert.equal(this.state.names, null, `${this.name} merged a second time`);
        assert.equal(this.state.namesError, PAGE_WORDS.namesChanged);
      }
    } else if (out.request.body.otherNames !== undefined) {
      this.refusals = 0;
    }
  }

  /** No silent loss: a stored list changes only in keys this screen's person touched. */
  #noSilentLoss(before: readonly string[], after: readonly string[]): void {
    const count = (list: readonly string[]) => {
      const counts = new Map<string, number>();
      for (const name of list) counts.set(matchKey(name), (counts.get(matchKey(name)) ?? 0) + 1);
      return counts;
    };
    const [was, now] = [count(before), count(after)];
    for (const key of new Set([...was.keys(), ...now.keys()])) {
      if ((was.get(key) ?? 0) === (now.get(key) ?? 0)) continue;
      assert.ok(this.touched.has(key), `${this.name} stored ${JSON.stringify(after)} over ${JSON.stringify(before)}, changing ${key}, which its person never touched`);
    }
  }
}

type Ev =
  | { e: "add"; s: number; n: number }
  | { e: "remove"; s: number; n: number }
  | { e: "send"; s: number }
  | { e: "deliver"; s: number; how: How }
  | { e: "read"; s: number }
  | { e: "keep"; s: number; on: boolean }
  | { e: "resend"; s: number }
  | { e: "other"; n: number; remove: boolean };

const screen = fc.nat({ max: 1 });
const EV: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ e: fc.constant("add" as const), s: screen, n: fc.nat({ max: NAMES.length - 1 }) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("remove" as const), s: screen, n: fc.nat({ max: 9 }) }) },
  { weight: 6, arbitrary: fc.record({ e: fc.constant("send" as const), s: screen }) },
  { weight: 6, arbitrary: fc.record({ e: fc.constant("deliver" as const), s: screen, how: fc.constantFrom<How>("ok", "ok", "ok", "lost", "dropped") }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("read" as const), s: screen }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("keep" as const), s: screen, on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("resend" as const), s: screen }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("other" as const), n: fc.nat({ max: NAMES.length - 1 }), remove: fc.boolean() }) },
);

function run(events: readonly Ev[]): void {
  const server = new Server();
  const screens = [new Screen(server, "screen A"), new Screen(server, "screen B")];
  for (const s of screens) {
    s.dispatch({ type: "read" });
    s.send();
    s.deliver("ok");
  }
  for (const ev of events) {
    switch (ev.e) {
      case "add":
        screens[ev.s]!.add(NAMES[ev.n]!);
        break;
      case "remove":
        screens[ev.s]!.remove(ev.n);
        break;
      case "send":
        screens[ev.s]!.send();
        break;
      case "deliver":
        screens[ev.s]!.deliver(ev.how);
        break;
      case "read":
        screens[ev.s]!.dispatch({ type: "read" });
        break;
      case "keep":
        // A copy kept on the device holds a write that met no answer for the connection, rather than refusing it.
        screens[ev.s]!.dispatch({ type: "keep", on: ev.on });
        break;
      case "resend":
        screens[ev.s]!.dispatch({ type: "resend" });
        break;
      case "other": {
        // A third writer, outside the model, changes the stored list.
        const name = NAMES[ev.n]!;
        if (ev.remove) server.names = server.names.filter((n) => matchKey(n) !== matchKey(name));
        else if (server.names.length < NAMES_MAX) server.names = [...server.names, name];
        server.version++;
        break;
      }
    }
  }
  // Settles: the connection holds, every held write goes again, and every request is answered.
  for (let round = 0; round < 50; round++) {
    let busy = false;
    for (const s of screens) {
      s.dispatch({ type: "resend" });
      if (s.out === null) s.send();
      if (s.out !== null) {
        busy = true;
        s.deliver("ok");
      }
    }
    if (!busy) break;
  }
  for (const s of screens) {
    assert.equal(s.out, null, `${s.name} never settled`);
    s.dispatch({ type: "read" });
    s.send();
    s.deliver("ok");
    assert.deepEqual(namesOf(s.state), server.names, `${s.name} shows another list than the stored one`);
    assert.equal(s.state.names, null, `${s.name} still intends a list`);
    assert.equal(nextToSend(s.state), null, `${s.name} has something left to send`);
    // A refused name stays typed with its words, to go again once edited, as milestone 3 has it.
    if (s.state.namesError === null) assert.equal(s.state.nameDraft, null, `${s.name} still shows a name being added`);
  }
}

test("two screens and a third writer never lose each other's Other names, merge once, then say so, and settle on the stored list", () => {
  holds(
    fc.property(fc.array(EV, { maxLength: 80 }), (events) => run(events)),
    400,
  );
});

test("a screen's write over a list another writer changed merges its own edits once onto it, by key, and is stored", () => {
  const server = new Server();
  server.names = ["Ash", "Corin"];
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  // Another writer adds Vell and spells Ash its own way.
  server.names = ["Vell", "ASH", "Corin"];
  a.remove(0);
  a.remove(0);
  a.add("Mira");
  assert.deepEqual(a.state.names, ["Mira"]);
  a.send();
  assert.deepEqual(a.out?.request, { kind: "write", body: { otherNames: ["Mira"], otherNamesBase: ["Ash", "Corin"] } });
  a.deliver("ok");
  // Refused once, merged by key: the removal of Ash takes ASH, Corin goes, Vell stays and Mira joins.
  assert.deepEqual(a.state.names, ["Vell", "Mira"]);
  assert.deepEqual(a.state.namesBase, ["Vell", "ASH", "Corin"]);
  assert.equal(a.state.namesError, null);
  a.send();
  a.deliver("ok");
  assert.deepEqual(server.names, ["Vell", "Mira"]);
  assert.equal(a.state.names, null);
  assert.equal(a.state.nameDraft, null);
  assert.equal(a.state.namesMerged, false);
});

test("a name added that the stored list already holds under another spelling sends nothing more, and its field closes", () => {
  const server = new Server();
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  server.names = ["Vell", "Ash"];
  a.add("ash");
  a.send();
  a.deliver("ok");
  assert.equal(a.state.names, null);
  assert.deepEqual(namesOf(a.state), ["Vell", "Ash"]);
  assert.equal(a.state.nameDraft, null);
  assert.equal(a.state.namesError, null);
  assert.equal(nextToSend(a.state), null);
});

test("a second names_changed in a row shows the stored list with words, closes the name being added and sends nothing more", () => {
  const server = new Server();
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  server.names = ["Vell"];
  a.add("Mira");
  a.send();
  a.deliver("ok");
  assert.deepEqual(a.state.names, ["Vell", "Mira"]);
  server.names = ["Vell", "Corin"];
  a.send();
  a.deliver("ok");
  assert.equal(a.state.names, null);
  assert.deepEqual(namesOf(a.state), ["Vell", "Corin"]);
  assert.equal(a.state.namesError, PAGE_WORDS.namesChanged);
  assert.equal(nextToSend(a.state), null);
  assert.deepEqual(server.names, ["Vell", "Corin"]);
  // The person adds theirs again: a new list, which merges once more if it must.
  a.add("Mira");
  assert.equal(a.state.namesMerged, false);
  a.send();
  a.deliver("ok");
  assert.deepEqual(server.names, ["Vell", "Corin", "Mira"]);
});

test("a write whose answer was lost, then an edit, goes on the list it stored rather than merging, so a removal sticks", () => {
  const server = new Server();
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  a.dispatch({ type: "keep", on: true });
  a.add("Ash");
  a.send();
  a.deliver("lost");
  assert.deepEqual(server.names, ["Ash"]);
  assert.deepEqual(a.state.namesMaybe, [["Ash"]]);
  a.remove(0);
  a.dispatch({ type: "resend" });
  a.send();
  // Sent with the base it was built on, and refused with the list this screen stored: it goes again on that list.
  a.deliver("ok");
  assert.deepEqual(a.state.names, []);
  assert.deepEqual(a.state.namesBase, ["Ash"]);
  assert.equal(a.state.namesMerged, false);
  a.send();
  a.deliver("ok");
  assert.deepEqual(server.names, []);
});

test("a copy's properties sent with the names go again with them after the merge, then without them after a second refusal", () => {
  const server = new Server();
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  a.dispatch({ type: "keep", on: true });
  a.dispatch({ type: "adoptNames", list: ["Mira"], base: [] });
  a.dispatch({ type: "sendProps", input: { title: "Corin" }, ask: 1, names: true });
  server.names = ["Vell"];
  a.send();
  assert.deepEqual(a.out?.request, { kind: "write", body: { title: "Corin", otherNames: ["Mira"], otherNamesBase: [] }, ask: 1, copy: true });
  a.deliver("ok");
  const again = a.state.queue[0];
  assert.equal(again?.kind === "props" && again.ask === 1 && again.names === true, true, "the copy's write goes again first, with the names");
  server.names = ["Vell", "Corin"];
  a.send();
  assert.deepEqual(a.out?.request, { kind: "write", body: { title: "Corin", otherNames: ["Vell", "Mira"], otherNamesBase: ["Vell"] }, ask: 1, copy: true });
  a.deliver("ok");
  assert.equal(a.state.namesError, PAGE_WORDS.namesChanged);
  a.send();
  assert.deepEqual(a.out?.request, { kind: "write", body: { title: "Corin" }, ask: 1, copy: true }, "the title still goes, without the names");
  a.deliver("ok");
  assert.deepEqual(server.names, ["Vell", "Corin"]);
});
