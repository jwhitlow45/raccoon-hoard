import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { EMPTY_BODY, matchKey, type Page, type PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { ApiError } from "./api.ts";
import { CopySender } from "./copySender.ts";
import { DeviceStore, propertiesInput, type CopyProps, type Edits, type Guard, type KeptField, type WriteResult } from "./deviceStore.ts";
import { holdsAsync, MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper } from "./epoch.ts";
import { keptNames, withKept } from "./pageCopy.ts";
import { keptFieldWords } from "./editorWords.ts";
import { editsChanging } from "./deviceStore.ts";
import { initialPage, NAMES_MAX, namesLocked, namesOf, nextToSend, reducePage, requestOf, unsentProperties, type Op, type Outcome, type PageEvent, type PageState, type Request } from "./pageState.ts";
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
const NAMES = ["Ash", "ash", "Vell", "VELL", "Mira", "mira", "Corin", "Bree", "Dov", "Ilse", "Tam", "Wren", "The Ancient Order of the Ash", "The Ancient Order of the Elm", "Harbormaster of Saltmere", "Harbormaster of Salt Bay"];

type How = "ok" | "lost" | "dropped";

class Server {
  names: string[] = [];
  title = "Saltmere";
  version = 0;

  page(): Page {
    return {
      id: PAGE_ID,
      type: "person",
      title: this.title,
      audience: { kind: "dms", readers: [] },
      fields: this.names.length === 0 ? {} : { [OTHER_NAMES]: [...this.names] },
      body: EMPTY_BODY,
      bodyRev: 0,
      links: {},
      updatedAt: `v${this.version}`,
      canEdit: true,
      trashed: false,
      trash: null,
      images: [],
      cover: null,
      secrets: [],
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
    if (body.title !== undefined) this.title = body.title;
    this.version++;
    const page = this.page();
    return { outcome: { properties: { id: page.id, type: page.type, title: page.title, fields: page.fields, updatedAt: page.updatedAt }, links: {} }, stored: { before, after: [...this.names] } };
  }
}

class Screen {
  state: PageState = initialPage({ role: "dm", archived: false });
  out: { op: Op; request: Request } | null = null;
  /** Each key this screen's person added or removed, shared by every screen of one device's person. */
  readonly touched: Set<string>;
  /** Refusals for another writer's list in a row, not counting one that met this screen's own stored list. */
  refusals = 0;

  readonly server: Server;
  readonly name: string;

  constructor(server: Server, name: string, touched = new Set<string>()) {
    this.server = server;
    this.name = name;
    this.touched = touched;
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
      if (before.namesSent.some((list) => JSON.stringify(list) === now)) return;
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
  assert.deepEqual(a.state.namesSent, [["Ash"]]);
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

test("a write stored with its answer lost, then another writer's change, then a removal of its name: the merge removes it (M4-NAMES-BASE)", () => {
  const server = new Server();
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  a.dispatch({ type: "keep", on: true });
  a.add("Vell");
  a.send();
  a.deliver("lost");
  server.names = ["Vell", "Ash"];
  // A read that shows neither list keeps the list sent, as it may be stored and changed since.
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  assert.deepEqual(a.state.namesSent, [["Vell"]]);
  a.remove(0);
  a.dispatch({ type: "resend" });
  for (let i = 0; i < 6; i++) {
    a.send();
    a.deliver("ok");
  }
  assert.deepEqual(server.names, ["Ash"]);
  assert.equal(a.state.names, null);
  assert.equal(a.state.namesError, null);
});

test("a second refusal after a merged write was stored with its answer lost keeps the person's later removal apart with words (M4-NAMES-BASE)", () => {
  const server = new Server();
  const a = new Screen(server, "screen A");
  a.dispatch({ type: "read" });
  a.send();
  a.deliver("ok");
  a.dispatch({ type: "keep", on: true });
  server.names = ["Vell"];
  a.add("Mira");
  a.send();
  // Refused once: merged onto Vell.
  a.deliver("ok");
  assert.equal(a.state.namesMerged, true);
  a.send();
  // The merged list is stored, its answer lost.
  a.deliver("lost");
  assert.deepEqual(server.names, ["Vell", "Mira"]);
  a.remove(1);
  server.names = ["Vell", "Mira", "Corin"];
  a.dispatch({ type: "resend" });
  a.send();
  a.deliver("ok");
  assert.equal(a.state.namesError, PAGE_WORDS.namesChanged);
  assert.deepEqual(
    a.state.namesAside.map(({ edit }) => edit),
    [{ remove: "Mira" }],
    "the removal of Mira, which the server still holds, is kept with words",
  );
});

test("OPUS-7: a second refusal keeps apart only what the stored list lacks, once a name, so a name another device also added is not said to be unsaved", () => {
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
  a.remove(0);
  // Another device added Mira too, and Ash.
  server.names = ["Vell", "Mira", "Ash"];
  a.send();
  a.deliver("ok");
  assert.equal(a.state.namesError, PAGE_WORDS.namesChanged);
  assert.deepEqual(
    a.state.namesAside.map(({ edit }) => edit),
    [{ remove: "Vell" }],
    "the removal of Vell, which the stored list holds, and not the add of Mira, which it holds already",
  );
});

test("OPUS-7: the edits kept apart are those that would change the stored list, one a name", () => {
  assert.deepEqual(
    editsChanging(["Vell", "Mira"], [{ remove: "Ash" }, { add: "Vell" }, { add: "Corin" }, { add: "corin" }, { remove: "Mira" }, { remove: "mira" }]),
    [{ add: "corin" }, { remove: "Mira" }],
    "each name as the edits leave it, the last spelling winning",
  );
});

test("ASTRA-06, OPUS-9: a respelling is kept apart as a respelling, never a removal, and nothing when the stored list already has the spelling", () => {
  assert.deepEqual(editsChanging(["Ash", "Vell", "Corin"], [{ remove: "Ash" }, { add: "ASH" }]), [{ respell: "Ash", to: "ASH" }]);
  assert.deepEqual(editsChanging(["ASH", "Vell"], [{ remove: "Ash" }, { add: "ASH" }]), []);
  assert.deepEqual(editsChanging(["Vell"], [{ remove: "Ash" }, { add: "ASH" }]), [{ add: "ASH" }], "a name the stored list lacks is an add");
  const [kept] = keptNames([{ respell: "Ash", to: "ASH" }], PAGE_WORDS.namesChanged);
  assert.deepEqual(kept, { key: "other_names+ash", label: "Other names", value: "ASH", respelled: "Ash", why: PAGE_WORDS.namesChanged });
  assert.equal(
    keptFieldWords("Other names", "person", PAGE_WORDS.namesChanged, false, undefined, "ASH", "Ash"),
    "Changing Ash to ASH in Other names wasn't saved. Other names changed on another device. Check them, then add yours again. It's kept on this device.",
  );
});

for (const [name, base, first, merged, second] of [
  ["ASTRA-06's", ["Ash"], ["Ash", "Vell"], ["Vell", "ASH"], ["Ash", "Vell", "Corin"]],
  ["OPUS-9's", ["Ash", "Vell"], ["Ash", "Vell", "Mira"], ["Vell", "Mira", "ASH"], ["Ash", "Vell", "Mira", "Corin"]],
] as const) {
  test(`${name} sequence: a respelling met by a second refusal is kept apart as that respelling`, () => {
    const server = new Server();
    server.names = [...base];
    const a = new Screen(server, "screen A");
    a.dispatch({ type: "read" });
    a.send();
    a.deliver("ok");
    a.remove(0);
    a.add("ASH");
    server.names = [...first];
    a.send();
    a.deliver("ok");
    assert.deepEqual(a.state.names, merged, "the merge respells");
    server.names = [...second];
    a.send();
    a.deliver("ok");
    assert.equal(a.state.namesError, PAGE_WORDS.namesChanged);
    assert.deepEqual(
      a.state.namesAside.map(({ edit }) => edit),
      [{ respell: "Ash", to: "ASH" }],
    );
  });
}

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

/*
 * The same two devices, each with its copy on the device, which a screen
 * writes after every step as the page's copy does, and which outlives the
 * screen: a device reloads at any step, its request out stored or not, and
 * a new screen takes the copy up as `followProps()` does, and while no
 * screen is open, the device's real background sender (copySender.ts)
 * sends the copy at any step, its answers lost or not. Named invariants,
 * beside No silent loss and One merge, then words:
 *
 * - **No word, no change**: once everyone stops and every copy is sent or
 *   left for its page, a key only one person touched is stored as that
 *   person's last edit left it, added or removed, unless their device kept
 *   it apart with words. So no name a person added or removed is lost or
 *   brought back without a word.
 * - **Settles**: every device then reads the stored list, with nothing left
 *   to send.
 */

const ACCOUNT = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const SESSION = "11111111-1111-4111-8111-111111111111";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";

/**
 * The device's store, where another tab of the device can save a newer
 * title just before the background sender's first write of a send, the one
 * that records the names it sends, and strip the older title from the copy,
 * as `strip()` does (round 2, ASTRA-03).
 */
class HookedStore extends DeviceStore {
  beforeNextWrite: (() => Promise<void>) | null = null;

  override async write(guard: Guard, next: Edits | null | ((stored: Edits | null) => Edits | null)): Promise<WriteResult> {
    const hook = this.beforeNextWrite;
    if (hook !== null && typeof next === "function") {
      this.beforeNextWrite = null;
      await hook();
    }
    return super.write(guard, next);
  }
}

class Device {
  readonly storage = new MemoryStorage();
  readonly store = new HookedStore({ storage: () => this.storage, lock: new QueueLock().lock, mark: testMark });
  readonly epochs = new EpochKeeper({ store: this.store, post: () => undefined });
  readonly sender: CopySender;
  readonly server: Server;
  readonly name: string;
  /** Each key this device's person touched, and their last edit of it. */
  readonly touched = new Set<string>();
  /** Each key's last edit by this device's person: the spelling they left, or null for a removal. */
  readonly last = new Map<string, string | null>();
  /** The values the device's copy keeps apart now, with their words, by the name's key. */
  readonly reported = new Map<string, KeptField[]>();
  screen: Screen | null = null;
  guard: Guard | null = null;
  #tokens = 0;
  #asks = 0;
  /** Whether the sender's next answer is lost after the server took the write. */
  loseNext = false;
  /** Checks that failed inside the sender's requests, which the sender would take as a failure for now. */
  readonly broken: unknown[] = [];

  #check(run: () => void): void {
    try {
      run();
    } catch (err) {
      this.broken.push(err);
    }
  }

  constructor(server: Server, name: string) {
    this.server = server;
    this.name = name;
    this.sender = new CopySender({
      store: this.store,
      epochs: this.epochs,
      account: () => ACCOUNT,
      withPageLock: async (_account, _page, run) => (this.screen === null ? run(() => this.screen === null) : null),
      net: {
        read: async () => this.server.page(),
        saveBody: async () => {
          throw new Error("no body in this model");
        },
        setProperties: async (_c, _p, props) => {
          // The sender takes any error but the server's as a failure for now, so a broken check is kept for the step.
          this.#check(() => {
            // Only the copy's current properties go: a title another tab wrote over is out of the copy, and never sent.
            if (props.title !== undefined) assert.equal(this.store.record(ACCOUNT, PAGE_ID)?.edits?.props?.title, props.title, `${this.name}'s sender sent a title its copy no longer holds`);
          });
          const { outcome, stored } = this.server.write(propertiesInput(props));
          if (stored !== null) this.#check(() => noSilentLoss(this.name, this.touched, stored.before, stored.after));
          if ("error" in outcome) throw outcome.error;
          if (this.loseNext) {
            this.loseNext = false;
            throw new ApiError(0, "network", null);
          }
          return {};
        },
      },
      token: () => `sender-${++this.#tokens}`,
      newId: () => `00000000-0000-4000-8000-${String(++this.#tokens).padStart(12, "0")}`,
      signedOut: () => undefined,
    });
  }

  async start(): Promise<void> {
    await this.epochs.adopt(this.epochs.ticket(), ACCOUNT, SESSION);
  }

  /** The page opens: a screen reads it, takes the page's copy, and takes up the copy's names as `followProps()` does. */
  async open(): Promise<void> {
    if (this.screen !== null) return;
    const screen = new Screen(this.server, this.name, this.touched);
    this.screen = screen;
    this.guard = { account: ACCOUNT, page: PAGE_ID, epoch: this.epochs.mine() ?? "", token: `editor-${++this.#tokens}` };
    const claimed = await this.store.claim(this.guard);
    assert.equal(claimed.kind, "ok");
    const edits = claimed.kind === "ok" ? claimed.edits : null;
    screen.dispatch({ type: "read" });
    screen.send();
    screen.deliver("ok");
    screen.dispatch({ type: "keep", on: true });
    const props = edits?.props ?? null;
    if (props?.otherNames !== undefined) {
      screen.dispatch({ type: "adoptNames", list: props.otherNames, ...(props.otherNamesBase === undefined ? {} : { base: props.otherNamesBase }), ...(props.otherNamesSent === undefined ? {} : { sent: props.otherNamesSent }) });
      screen.dispatch({ type: "sendProps", input: {}, ask: ++this.#asks, names: true });
    }
    await this.persist();
  }

  /**
   * The screen's copy, as the page's copy keeps it: the names not yet
   * acknowledged, and the names the store gave up kept apart once.
   */
  async persist(): Promise<void> {
    const screen = this.screen;
    if (screen === null || this.guard === null) return;
    const aside = screen.state.namesAside;
    const fields = aside.flatMap(({ edit, why }) => keptNames([edit], why));
    if (aside.length > 0) screen.dispatch({ type: "namesAsideKept", count: aside.length });
    const unsent = unsentProperties(screen.state);
    const names: CopyProps | null =
      unsent === null || (unsent.otherNames === undefined && unsent.title === undefined)
        ? null
        : {
            ...(unsent.title === undefined ? {} : { title: unsent.title }),
            ...(unsent.otherNames === undefined ? {} : { otherNames: unsent.otherNames }),
            ...(unsent.otherNamesBase === undefined ? {} : { otherNamesBase: unsent.otherNamesBase }),
            ...(unsent.otherNamesSent === undefined ? {} : { otherNamesSent: unsent.otherNamesSent }),
          };
    const result = await this.store.write(this.guard, (stored): Edits => {
      // One at a time, as followProps() keeps each given-up name.
      let bounded = { kept: [...(stored?.kept ?? [])], lines: [...(stored?.lines ?? [])] };
      for (const field of fields) bounded = withKept(bounded.kept, bounded.lines, [field]);
      return { campaign: CAMPAIGN, title: "Saltmere", at: 1, ackRev: 0, pending: null, body: null, newLinks: {}, props: names, ...bounded, stuck: null };
    });
    assert.ok(result === "ok" || result === "gone", `${this.name}'s copy was not written: ${result}`);
    this.#noteKept();
  }

  /**
   * The keys the copy keeps apart with words now. Nobody discards one in
   * this model, so a name counts as said only while its kept value is still
   * there: one another kept value replaced was lost without a word.
   */
  #noteKept(): void {
    this.reported.clear();
    for (const k of this.store.record(ACCOUNT, PAGE_ID)?.edits?.kept ?? []) {
      const key = matchKey(String(k.value ?? k.removed ?? ""));
      this.reported.set(key, [...(this.reported.get(key) ?? []), k]);
    }
  }

  /** The page closes or reloads: a request out is stored or not, its answer lost, and the copy stays as last written. */
  async close(landed: boolean): Promise<void> {
    const screen = this.screen;
    if (screen === null || this.guard === null) return;
    const out = screen.out;
    if (out !== null && out.request.kind === "write" && landed) {
      const { stored } = this.server.write(out.request.body);
      if (stored !== null) noSilentLoss(this.name, this.touched, stored.before, stored.after);
    }
    await this.persist();
    await this.store.release(this.guard);
    this.screen = null;
    this.guard = null;
  }

  edit(kind: "add" | "remove" | "respell", n: number): void {
    const screen = this.screen;
    if (screen === null || screen.state.view !== "ready" || namesLocked(screen.state)) return;
    const shown = namesOf(screen.state);
    if (kind === "add") {
      // As the panel: a name's field takes one name at a time, while Remove works beside it.
      if (screen.state.nameDraft !== null) return;
      const name = NAMES[n % NAMES.length]!;
      if (shown.some((s) => matchKey(s) === matchKey(name)) || shown.length >= NAMES_MAX) return;
      screen.add(name);
      if (namesOf(screen.state).some((s) => s === name)) this.last.set(matchKey(name), name);
    } else if (kind === "respell") {
      // Remove a name, then add it again spelled another way: one name, its spelling changed (round 3, ASTRA-06).
      if (shown.length === 0 || screen.state.nameDraft !== null) return;
      const name = shown[n % shown.length]!;
      const to = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
      if (to === name) return;
      screen.remove(n);
      this.last.set(matchKey(name), null);
      screen.add(to);
      if (namesOf(screen.state).some((s) => s === to)) this.last.set(matchKey(to), to);
    } else {
      if (shown.length === 0) return;
      const name = shown[n % shown.length]!;
      screen.remove(n);
      this.last.set(matchKey(name), null);
    }
  }

  /** The person writes a new title on the open screen. */
  title(): void {
    const screen = this.screen;
    if (screen === null || screen.state.view !== "ready") return;
    const value = `Title ${++titles.count}`;
    screen.dispatch({ type: "type", key: "title", value });
    screen.dispatch({ type: "submit", key: "title" });
  }

  /** Another tab of this device saves a newer title just before the sender's next recording write, and strips the copy's. */
  stripAtSend(): void {
    this.store.beforeNextWrite = async () => {
      this.server.title = `Title ${++titles.count}`;
      await this.store.strip(ACCOUNT, this.epochs.mine() ?? "", PAGE_ID, { title: { id: "typed since", at: 1 } });
    };
  }

  async send(how: "ok" | "lost" | "dropped", strip = false): Promise<void> {
    const screen = this.screen;
    if (screen === null) {
      if (strip) this.stripAtSend();
      this.loseNext = how === "lost";
      await this.sender.run();
      this.loseNext = false;
      this.store.beforeNextWrite = null;
      this.#noteKept();
      return;
    }
    if (screen.out === null) screen.send();
    else screen.deliver(how);
    if (how !== "ok") screen.dispatch({ type: "resend" });
  }

  /** Whether the device's copy still holds names to send. */
  holdsNames(): boolean {
    return this.store.record(ACCOUNT, PAGE_ID)?.edits?.props?.otherNames !== undefined;
  }
}

/** The titles the people write, numbered in the order written. */
const titles = { count: 0 };

/** No silent loss, for a write from any of a device's screens or its sender. */
function noSilentLoss(name: string, touched: ReadonlySet<string>, before: readonly string[], after: readonly string[]): void {
  const count = (list: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const n of list) counts.set(matchKey(n), (counts.get(matchKey(n)) ?? 0) + 1);
    return counts;
  };
  const [was, now] = [count(before), count(after)];
  for (const key of new Set([...was.keys(), ...now.keys()])) {
    if ((was.get(key) ?? 0) === (now.get(key) ?? 0)) continue;
    assert.ok(touched.has(key), `${name} stored ${JSON.stringify(after)} over ${JSON.stringify(before)}, changing ${key}, which its person never touched`);
  }
}

type Step =
  | { e: "edit"; d: number; kind: "add" | "remove" | "respell"; n: number }
  | { e: "send"; d: number; how: "ok" | "lost" | "dropped"; strip: boolean }
  | { e: "title"; d: number }
  | { e: "reload"; d: number; landed: boolean }
  | { e: "close"; d: number; landed: boolean }
  | { e: "open"; d: number }
  | { e: "read"; d: number }
  | { e: "other"; n: number; remove: boolean };

const STEP: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ e: fc.constant("edit" as const), d: fc.nat({ max: 1 }), kind: fc.constantFrom<"add" | "remove" | "respell">("add", "add", "remove", "respell"), n: fc.nat({ max: NAMES.length - 1 }) }) },
  { weight: 8, arbitrary: fc.record({ e: fc.constant("send" as const), d: fc.nat({ max: 1 }), how: fc.constantFrom<"ok" | "lost" | "dropped">("ok", "ok", "lost", "dropped"), strip: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("title" as const), d: fc.nat({ max: 1 }) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("reload" as const), d: fc.nat({ max: 1 }), landed: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("close" as const), d: fc.nat({ max: 1 }), landed: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("open" as const), d: fc.nat({ max: 1 }) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("read" as const), d: fc.nat({ max: 1 }) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("other" as const), n: fc.nat({ max: NAMES.length - 1 }), remove: fc.boolean() }) },
);

async function runDevices(steps: readonly Step[], initial: readonly string[] = []): Promise<void> {
  const server = new Server();
  // Names stored before the devices open, which no person is counted as touching.
  server.names = [...initial];
  const devices = [new Device(server, "device A"), new Device(server, "device B")];
  const third = new Set<string>();
  for (const d of devices) {
    await d.start();
    await d.open();
  }
  for (const step of steps) {
    if (step.e === "other") {
      const name = NAMES[step.n]!;
      third.add(matchKey(name));
      if (step.remove) server.names = server.names.filter((n) => matchKey(n) !== matchKey(name));
      else if (server.names.length < NAMES_MAX && !server.names.some((n) => matchKey(n) === matchKey(name))) server.names = [...server.names, name];
      server.version++;
      continue;
    }
    const d = devices[step.d]!;
    if (step.e === "edit") d.edit(step.kind, step.n);
    else if (step.e === "send") await d.send(step.how, step.strip);
    else if (step.e === "title") d.title();
    else if (step.e === "reload") {
      await d.close(step.landed);
      await d.open();
    } else if (step.e === "close") await d.close(step.landed);
    else if (step.e === "read") d.screen?.dispatch({ type: "read" });
    else await d.open();
    await d.persist();
    for (const each of devices) if (each.broken.length > 0) throw each.broken[0];
  }
  // Settles: every open screen sends what it holds, closes, and each device's sender sends its copy. A copy left for
  // its page is opened there, as the person would, and the round goes again.
  for (let round = 0; round < 10; round++) {
    for (const d of devices) {
      const screen = d.screen;
      if (screen === null) continue;
      for (let i = 0; i < 40; i++) {
        screen.dispatch({ type: "resend" });
        if (screen.out === null) screen.send();
        if (screen.out === null) break;
        screen.deliver("ok");
        await d.persist();
      }
      await d.close(false);
    }
    for (const d of devices) await d.send("ok");
    const left = devices.filter((d) => d.holdsNames());
    if (left.length === 0) break;
    for (const d of left) await d.open();
  }
  for (const d of devices) {
    if (d.broken.length > 0) throw d.broken[0];
    assert.equal(d.holdsNames(), false, `${d.name} never sent its names`);
    // Settles.
    await d.open();
    assert.deepEqual(namesOf(d.screen!.state), server.names, `${d.name} reads another list than the stored one`);
    assert.equal(nextToSend(d.screen!.state), null, `${d.name} has something left to send`);
    await d.close(false);
  }
  // No word, no change.
  for (const d of devices) {
    const other = devices.find((o) => o !== d)!;
    for (const [key, edit] of d.last) {
      if (third.has(key) || other.touched.has(key)) continue;
      const stored = server.names.find((n) => matchKey(n) === key) ?? null;
      if (stored === edit) continue;
      // The stored list is not as the person left the name, so a kept value must say what they did: their removal, or
      // the spelling they left, as an add or a respelling, never a removal of a name they respelled (round 3, ASTRA-06).
      const said = (d.reported.get(key) ?? []).some((k) => (edit === null ? k.removed !== undefined : k.value === edit));
      assert.ok(said, edit === null ? `${d.name}'s person last removed ${key}, which the server holds without a word` : `${d.name}'s person last left ${key} as ${edit}, which the server holds as ${stored} without a word that says so`);
    }
  }
}

test("two devices that reload from their copies and send them in the background at any step never lose or bring back a name without a word", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.array(STEP, { maxLength: 60 }), fc.subarray(NAMES.filter((n, i) => NAMES.findIndex((m) => matchKey(m) === matchKey(n)) === i), { maxLength: 6 }), (steps, initial) => runDevices(steps, initial)),
    1_500,
  );
});

/** The long names that share a start, which only the devices' people edit here, and the short ones only the third writer does. */
const LONG = NAMES.flatMap((n, i) => (n.length > 20 ? [i] : []));
const SHORT = NAMES.flatMap((n, i) => (n.length <= 20 ? [i] : []));

/**
 * The same model aimed at round 2's classes, one property each, so neither
 * crowds the other out. First, long names that share their start, refused
 * twice and kept apart together (ASTRA-04, OPUS-6).
 */
const HOT_KEYS: fc.Arbitrary<Step> = fc.oneof(
  // Only device A's person edits the long names, so each stays one person's to check.
  { weight: 4, arbitrary: fc.record({ e: fc.constant("edit" as const), d: fc.constant(0), kind: fc.constantFrom<"add" | "remove" | "respell">("add", "remove", "remove", "respell"), n: fc.constantFrom(...LONG) }) },
  { weight: 8, arbitrary: fc.record({ e: fc.constant("send" as const), d: fc.constantFrom(0, 0, 0, 1), how: fc.constantFrom<"ok" | "lost" | "dropped">("ok", "ok", "ok", "dropped"), strip: fc.constant(false) }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("close" as const), d: fc.constantFrom(0, 1), landed: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ e: fc.constant("open" as const), d: fc.constantFrom(0, 1) }) },
  { weight: 5, arbitrary: fc.record({ e: fc.constant("other" as const), n: fc.constantFrom(...SHORT), remove: fc.boolean() }) },
);

test("long names that share a start, refused together, each stay kept apart with words", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.array(HOT_KEYS, { maxLength: 50 }), fc.subarray(LONG.map((i) => NAMES[i]!), { minLength: 2 }), (steps, initial) => runDevices(steps, initial)),
    1_000,
  );
});

/** Then titles in a copy that another tab writes over during the background sender's recording write (ASTRA-03). */
const HOT_TITLES: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ e: fc.constant("edit" as const), d: fc.nat({ max: 1 }), kind: fc.constantFrom<"add" | "remove" | "respell">("add", "remove", "respell"), n: fc.constantFrom(...LONG) }) },
  { weight: 6, arbitrary: fc.record({ e: fc.constant("send" as const), d: fc.nat({ max: 1 }), how: fc.constantFrom<"ok" | "lost" | "dropped">("ok", "ok", "dropped"), strip: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ e: fc.constant("title" as const), d: fc.nat({ max: 1 }) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("close" as const), d: fc.nat({ max: 1 }), landed: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("open" as const), d: fc.nat({ max: 1 }) }) },
  { weight: 2, arbitrary: fc.record({ e: fc.constant("other" as const), n: fc.constantFrom(...SHORT), remove: fc.boolean() }) },
);

test("a title another tab wrote over while the background sender recorded its names never goes from the copy", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.array(HOT_TITLES, { maxLength: 40 }), fc.subarray(LONG.map((i) => NAMES[i]!)), (steps, initial) => runDevices(steps, initial)),
    1_000,
  );
});
