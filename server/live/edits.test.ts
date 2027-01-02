import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import fc from "fast-check";
import type { WebSocket } from "ws";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { BUSY_RETRY_S, CLOSE, EDIT_BYTES_RATE } from "#shared/live/limits.ts";
import { EDIT_SLICE_MAX, type EditMessage } from "#shared/live/messages.ts";
import type { LiveAccess } from "../pages/project.ts";
import { PoolBusy } from "../db.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { Allowances } from "./budgets.ts";
import { SendBuffers } from "./deliver.ts";
import { EditDoor } from "./door.ts";
import { JoinBytes } from "./editFrames.ts";
import { EDIT_RATE_RETRY_S, LiveEdits, type PlanAsk, type Planned } from "./edits.ts";
import { ApplyPastClock, useReadings } from "./conflicts.ts";
import { Executors, SYSTEM } from "./executor.ts";
import { LivePages, type PageSocket } from "./pages.ts";
import type { Seat } from "./registry.ts";
import { Rooms, type Loaded, type Room, type RoomSecret } from "./rooms.ts";

/**
 * The edit's wiring with a real door, rooms and access table, and sockets, a planner and a clock of the test's own
 * (docs/design/m5-coediting.md, section 5.5): what each path of an edit's task answers and leaves behind.
 */

const CAMPAIGN = "c1";
const PAGE = "00000000-0000-4000-8000-0000000000aa";

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: Buffer, _opts: unknown, cb: () => void): void {
    this.sent.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    cb();
  }
  terminate(): void {
    this.readyState = 3;
  }
}

type FakeSocket = PageSocket & { ws: FakeWs & WebSocket; closes: Array<{ code: number; reason: string }> };

function socket(account: string, n: number): FakeSocket {
  const seat = { session: `s-${account}`, account, campaign: CAMPAIGN, address: "x", ended: false, onEnded: null, role: "dm" } as unknown as Seat;
  return {
    id: `o-${account}-${n}`,
    account,
    session: seat.session,
    address: "x",
    campaign: CAMPAIGN,
    seat,
    tab: `00000000-0000-4000-8000-0000000000${String(10 + n).padStart(2, "0")}`,
    ws: new FakeWs() as unknown as FakeWs & WebSocket,
    queued: 0,
    settled: false,
    closing: false,
    closedWith: null,
    pages: new Map(),
    opening: new Map(),
    waiting: new Set(),
    modes: 0,
    busySince: null,
    busyLast: null,
    mostPages: 0,
    closes: [],
  };
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

const WRITES: LiveAccess = { edit: true, why: null, rev: 1, histories: { body: null, secrets: new Map() }, secrets: [] } as unknown as LiveAccess;

const SECRET = "00000000-0000-4000-8000-0000000000c5";

/** Everything an edit meets, the planner `plan` gives, with every account a writer of the page, which holds `SECRET` after its line where `secret`. */
async function wired(plan: (ask: PlanAsk) => Promise<Planned> = async () => ({ plans: new Map(), at: "2027-01-01 10:00:00+00" }), opts: { secret?: boolean; blind?: string; reloads?: Array<"busy" | "gone" | "rebuild">; joins?: { server: number }; body?: BodyJson; reads?: Array<Partial<Pick<LiveAccess, "rev" | "edit" | "why">> | null>; loadRevs?: number[]; leftMs?: number } = {}) {
  const executors = new Executors();
  const log = { warn: () => undefined, error: () => undefined, info: () => undefined };
  let pages: LivePages | null = null;
  // The page as stored, which each load builds the same, so the access table can name its secret before any load.
  const built = () => {
    const body = buildDocument(opts.body ?? ({ type: "doc", content: [paragraph("Harbor lights"), paragraph("Dock")] } as BodyJson), 2 ** 28 + 1);
    const secrets = new Map<string, RoomSecret>();
    if (opts.secret === true) {
      const ydoc = buildDocument({ type: "doc", content: [paragraph("Vault")] } as BodyJson, 2 ** 28 + 2);
      secrets.set(SECRET, { ydoc, history: "00000000-0000-4000-8000-0000000000b1", storedSv: Y.encodeStateVector(ydoc), anchor: anchorsIn(body, [{ id: SECRET, at: 1 }]).get(SECRET)!, place: 0 });
    }
    return { body, secrets };
  };
  const stored = built();
  // The edit rates' and the allowance's clock, which a test moves by hand.
  const clock = { now: 0 };
  let loads = 0;
  let bodyHistory = "00000000-0000-4000-8000-0000000000b0";
  const rooms = new Rooms({
    load: async (campaign, account, page): Promise<Loaded> => {
      // Each load after the first as `reloads` names it: refused, or the body built anew under a history of its own.
      const then = loads++ === 0 ? undefined : opts.reloads?.shift();
      if (then === "busy" || then === "gone") return { refused: then };
      const { body, secrets } = built();
      if (then === "rebuild") {
        bodyHistory = "00000000-0000-4000-8000-0000000000b9";
        const room: Room = { campaign, page, loader: account, client: 2 ** 28 + 9, owner: null, body: { ydoc: body, history: "00000000-0000-4000-8000-0000000000b9", storedSv: Y.encodeStateVector(body) }, secrets, handles: new Map(), deleted: new Set() };
        return { room, changed: new Set(["body"]), rev: 1 };
      }
      const room: Room = { campaign, page, loader: account, client: 2 ** 28 + 9, owner: null, body: { ydoc: body, history: "00000000-0000-4000-8000-0000000000b0", storedSv: Y.encodeStateVector(body) }, secrets, handles: new Map(), deleted: new Set() };
      return { room, changed: new Set(), rev: opts.loadRevs?.shift() ?? 1 };
    },
    executors,
    log,
    told: {
      stored: (room, rev, docs, marks) => pages!.stored(room, rev, docs, marks),
      unstored: (room, doc, why) => pages!.unstored(room, doc, why),
      lost: (room, docs) => pages!.lost(room, docs),
      changed: (room, docs) => pages!.changed(room, docs),
      compacted: (room, was) => pages!.compacted(room, was),
      loaded: (room) => pages!.loaded(room),
    },
    quietMs: 60_000,
    firstMs: 60_000,
    ...(opts.leftMs === undefined ? {} : { leftMs: opts.leftMs }),
  });
  const door = new EditDoor({ rooms, log });
  const sockets: FakeSocket[] = [];
  const buffers = new SendBuffers();
  pages = new LivePages({
    door,
    read: async (_c, viewer, ids, factsFor) => {
      // The account `blind` names reads the body alone. Each read takes the next of `reads`, null where the page is gone.
      const reads = [...stored.secrets].filter(() => viewer.account !== opts.blind);
      const secrets = reads.map(([id, x]) => ({ id, anchor: Buffer.from(x.anchor).toString("base64") }));
      const histories = { body: bodyHistory, secrets: new Map(reads.map(([id, x]) => [id, x.history] as const)) };
      const next = opts.reads?.shift();
      const access = new Map(next === null ? [] : ids.map((id) => [id, { ...WRITES, ...next, secrets, histories } as LiveAccess] as const));
      return { access, facts: new Map(factsFor(access).map((id) => [id, { links: {}, images: [] }] as const)), docs: new Map() };
    },
    followed: () => false,
    executors,
    rooms,
    socketsOf: () => sockets,
    dms: async () => [],
    buffers,
    log,
    close: (s, code, reason) => (s as FakeSocket).closes.push({ code, reason }),
    now: () => 0,
  });
  const allowances = new Allowances(() => clock.now);
  const joins = new JoinBytes(opts.joins);
  const edits = new LiveEdits({ rooms, door, pages, plan, allowances, joins, buffers, log, close: (s, code, reason) => (s as FakeSocket).closes.push({ code, reason }), abuse: (s) => (s as FakeSocket).closes.push({ code: CLOSE.abuse, reason: "abuse" }), now: () => clock.now });
  /** A socket of `account` with the page open in edit mode, and its tab's copy of the body. */
  const opened = async (account: string, tabId?: string) => {
    const s = socket(account, sockets.length);
    if (tabId !== undefined) Object.assign(s, { tab: tabId });
    sockets.push(s);
    pages!.open(s, PAGE, null, 1, 10);
    await until(() => s.ws.sent.some((m) => m.t === "opened"));
    const msg = s.ws.sent.find((m) => m.t === "opened")! as { m: number; body: { history: string; state: string } };
    const tab = new Y.Doc({ gc: true });
    tab.clientID = 100 + sockets.length;
    Y.applyUpdate(tab, Buffer.from(msg.body.state, "base64"));
    return { s, tab, m: msg.m, history: msg.body.history, n: 0 };
  };
  return { rooms, door, pages, edits, executors, allowances, joins, opened, clock };
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A letter typed at the start of the body of `tab`, as the edit its socket sends. */
function letter(t: { tab: Y.Doc; m: number; history: string; n: number }, words = "A"): EditMessage {
  const sv = Y.encodeStateVector(t.tab);
  ((t.tab.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, words);
  const update = Buffer.from(Y.encodeStateAsUpdate(t.tab, sv)).toString("base64");
  return { t: "edit", page: PAGE, n: ++t.n, m: t.m, seen: 0, typed: true, parts: [{ doc: "body", history: t.history, update }] };
}

const of = (s: FakeSocket, t: string) => s.ws.sent.filter((m) => m.t === t);

/** The thread's readings the test's own for its length, whose CPU time moves only as `spend()` says. */
function spentBy(t: { after: (fn: () => void) => void }): { spend: (ms: number) => void } {
  let cpu = 0;
  useReadings({ cpu: () => cpu, wall: () => cpu });
  t.after(() => useReadings(null));
  return { spend: (ms) => void (cpu += ms) };
}

/** Words whose letter's edit is past one slice and within two. */
const PASTE = "word ".repeat(9_000);

/** An edit's JSON in slices as a tab cuts them, each but the last at the bound. */
function slicesOf(edit: EditMessage): string[] {
  const whole = JSON.stringify(edit);
  const slices: string[] = [];
  for (let at = 0; at < whole.length; at += EDIT_SLICE_MAX) slices.push(whole.slice(at, at + EDIT_SLICE_MAX));
  return slices;
}

describe("the edit's task", () => {
  test("a planner with no free connection answers busy, as an open does there, and leaves no ticket in the door", async () => {
    const w = await wired(async () => {
      throw new PoolBusy("in_use", false, new Error("no connection"));
    });
    const a = await w.opened("dm");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.equal((of(a.s, "refused")[0] as { why: string }).why, "busy");
    assert.deepEqual(a.s.closes, [], "the socket stays open");
    assert.equal(w.door.held, 0, "no ticket left");
    await w.rooms.stop();
  });

  test("a joined edit still waiting for its task when its socket closes gives its bytes back", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    let release: (() => void) | null = null;
    w.executors.queue(CAMPAIGN, SYSTEM, 0, (done) => (release = done));
    await until(() => release !== null);
    const slices = slicesOf(letter(a, PASTE));
    for (const [i, slice] of slices.entries()) w.edits.receive(a.s, { t: "edit", page: PAGE, n: a.n, m: a.m, piece: { i, of: slices.length }, ...(i === 0 ? { histories: { body: a.history } } : {}), slice }, 100);
    assert.ok(w.joins.total > 0, "joined, its task waiting");
    w.pages.detach(a.s);
    w.edits.detach(a.s);
    assert.equal(w.joins.total, 0, "its bytes back with the socket");
    release!();
    await w.rooms.stop();
  });

  test("a reader who closes the page while the door takes the edit is left out of its relay, and every other holder and the sender hear it", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const c = await w.opened("dm3");
    // A take that waits a real turn of the event loop, as a door out of the thread would, with a close in that turn.
    const take = w.door.take.bind(w.door);
    w.door.take = async (ticket, numbers, writers) => {
      await new Promise((resolve) => setImmediate(resolve));
      w.pages.close(b.s, PAGE, 10);
      await new Promise((resolve) => setImmediate(resolve));
      return take(ticket, numbers, writers);
    };
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 1 || a.s.closes.length > 0);
    assert.deepEqual(a.s.closes, [], "the sender's socket stays open");
    assert.equal(of(a.s, "accepted").length, 1);
    assert.equal(of(c.s, "update").length, 1, "the other holder has its relay");
    assert.equal(of(b.s, "update").length, 0, "the reader who closed has none");
    await w.rooms.stop();
  });

  test("an edit that only moves a secret closes its socket 4003 as every edit did, since no relay carries a move yet", async () => {
    const w = await wired(undefined, { secret: true });
    const a = await w.opened("dm");
    // The open runs on the room's load, so the room and its secret stand by now.
    const anchor = Buffer.from(anchorsIn(w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc, [{ id: SECRET, at: 2 }]).get(SECRET)!).toString("base64");
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: 1, m: a.m, seen: 0, parts: [], secrets: { move: [{ id: SECRET, anchor }], order: [SECRET] } }, 100);
    await until(() => a.s.closes.length > 0 || of(a.s, "accepted").length > 0);
    assert.deepEqual(a.s.closes.map((c) => c.code), [CLOSE.violation]);
    assert.equal(of(a.s, "accepted").length, 0);
    await w.rooms.stop();
  });

  test("an edit whose stamp is past the last relay its subscription was sent closes its socket 4003", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    w.edits.receive(a.s, { ...letter(a), seen: 1 }, 100);
    await until(() => a.s.closes.length > 0 || of(a.s, "accepted").length > 0);
    assert.deepEqual(a.s.closes.map((c) => c.code), [CLOSE.violation]);
    assert.doesNotMatch(w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON(), /AHarbor/);
    await w.rooms.stop();
  });

  test("the account is charged the planning's thread time with the rest of the edit's work", async (t) => {
    const cpu = spentBy(t);
    const w = await wired(async (ask) => {
      ask.clock.run(() => cpu.spend(12_000));
      return { plans: new Map(), at: "2027-01-01 10:00:00+00" };
    });
    const a = await w.opened("dm");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 1);
    assert.ok(w.allowances.left("dm") <= 10_000 - 12_000, `${w.allowances.left("dm")} left`);
    await w.rooms.stop();
  });

  test("an edit in pieces whose first piece names another history than its subscription holds answers stale at once, and keeps nothing of it", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const slices = slicesOf(letter(a, PASTE));
    assert.equal(slices.length, 2);
    const other = "00000000-0000-4000-8000-0000000000e9";
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: a.n, m: a.m, piece: { i: 0, of: 2 }, histories: { body: other }, slice: slices[0]! }, 100);
    assert.deepEqual(of(a.s, "refused").map((m) => m.why), ["stale"]);
    assert.equal(w.joins.total, 0, "nothing kept");
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: a.n, m: a.m, piece: { i: 1, of: 2 }, slice: slices[1]! }, 100);
    assert.equal(of(a.s, "refused").length, 1, "its later piece dropped, unanswered");
    assert.deepEqual(a.s.closes, []);
    await w.rooms.stop();
  });
});

describe("the documents an edit's relay names (SOCKET-ASTRA-01, OPUS-2, FABLE-2)", () => {
  test("a part that changes nothing beside a letter in a secret tells a reader of the body alone nothing, numbers none of its relays, and stores no body", async () => {
    const w = await wired(undefined, { secret: true, blind: "dm2" });
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const opened = of(a.s, "opened")[0] as { secrets: Array<{ id: string; history: string; state: string }> };
    const secret = new Y.Doc({ gc: true });
    secret.clientID = 201;
    Y.applyUpdate(secret, Buffer.from(opened.secrets[0]!.state, "base64"));
    const sv = Y.encodeStateVector(secret);
    ((secret.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x");
    const letterInSecret = Buffer.from(Y.encodeStateAsUpdate(secret, sv)).toString("base64");
    // The two bytes 0 and 0: a body part that holds nothing, as a tab's grouped edit can carry.
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: ++a.n, m: a.m, seen: 0, parts: [{ doc: "body", history: a.history, update: "AAA=" }, { doc: SECRET, history: opened.secrets[0]!.history, update: letterInSecret }] }, 100);
    await until(() => of(a.s, "accepted").length === 1);
    assert.deepEqual(of(b.s, "update"), [], "the body's reader hears nothing of the secret");
    assert.deepEqual(of(a.s, "update").map((m) => (m as { parts: Array<{ doc: string }> }).parts.map((x) => x.doc)), [[SECRET]]);
    const room = w.rooms.get(CAMPAIGN, PAGE)!;
    assert.deepEqual([...w.rooms.unstoredOf(room)], [SECRET], "no store of a body that did not change");
    w.edits.receive(a.s, { ...letter(a), seen: 1 }, 100);
    await until(() => of(b.s, "update").length === 1);
    assert.equal((of(b.s, "update")[0] as { no: number }).no, 1, "the body's reader's next relay is its first");
    await w.rooms.stop();
  });

  test("a part that deletes again what another deleted, beside a letter in a secret, sets the body's mark with a number for every writer, one that reads the body alone among them (OPUS-17)", async () => {
    const w = await wired(undefined, { secret: true, blind: "dm3" });
    const [a, b, c] = [await w.opened("dm"), await w.opened("dm2"), await w.opened("dm3")];
    const cut = (t: typeof a) => {
      const sv = Y.encodeStateVector(t.tab);
      ((t.tab.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 1);
      return Buffer.from(Y.encodeStateAsUpdate(t.tab, sv)).toString("base64");
    };
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: ++a.n, m: a.m, seen: 0, parts: [{ doc: "body", history: a.history, update: cut(a) }] }, 100);
    await until(() => of(a.s, "accepted").length === 1 && of(c.s, "update").length === 1);
    // The second writer's tab has not taken that cut: it deletes the same letter again, beside a letter in the secret.
    const opened = of(b.s, "opened")[0] as { secrets: Array<{ history: string; state: string }> };
    const secret = new Y.Doc({ gc: true });
    secret.clientID = 202;
    Y.applyUpdate(secret, Buffer.from(opened.secrets[0]!.state, "base64"));
    const sv = Y.encodeStateVector(secret);
    ((secret.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x");
    const letterInSecret = Buffer.from(Y.encodeStateAsUpdate(secret, sv)).toString("base64");
    w.edits.receive(b.s, { t: "edit", page: PAGE, n: ++b.n, m: b.m, seen: 0, parts: [{ doc: "body", history: b.history, update: cut(b) }, { doc: SECRET, history: opened.secrets[0]!.history, update: letterInSecret }] }, 100);
    await until(() => of(b.s, "accepted").length === 1);
    assert.equal(of(c.s, "update").length, 1, "the body's reader alone heard the first cut alone");
    const mark = w.door.markOf(CAMPAIGN, PAGE, "body");
    assert.ok(mark !== null, "the body's mark is set");
    const key = (t: typeof a) => t.s.pages.get(PAGE)!.edits.key;
    assert.deepEqual(new Set(mark.relay.keys()), new Set([a, b, c].map(key)), "a number for every writer");
    assert.equal(mark.relay.get(key(c)), 1, "the reader of the body alone at its last relay");
    await w.rooms.stop();
  });
});

describe("an edit to a page whose room went (section 5.8, OPUS-1)", () => {
  test("loads the room again in its own task, as an open does, and is taken and relayed to each writer", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    assert.equal(w.rooms.get(CAMPAIGN, PAGE), null);
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 1 && of(b.s, "update").length === 1);
    assert.match(w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON(), /AHarbor lights/);
    assert.deepEqual([a.s.closes, of(a.s, "refused")], [[], []]);
    await w.rooms.stop();
  });

  test("a load that builds a document anew resets the sender's own subscription onto it, and the edit made under the old history answers stale", async () => {
    const w = await wired(undefined, { reloads: ["rebuild"] });
    const a = await w.opened("dm");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.deepEqual(of(a.s, "reset").map((m) => [m.doc, m.history]), [["body", "00000000-0000-4000-8000-0000000000b9"]]);
    assert.equal((of(a.s, "refused")[0] as { why: string }).why, "stale");
    assert.ok(a.s.ws.sent.indexOf(of(a.s, "reset")[0]!) < a.s.ws.sent.indexOf(of(a.s, "refused")[0]!), "the reset before the answer");
    await w.rooms.stop();
  });

  test("a load refused for now answers the edit busy at its turn, the subscription kept, and a page gone ends the subscription", async () => {
    const w = await wired(undefined, { reloads: ["busy", "gone"] });
    const a = await w.opened("dm");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.equal((of(a.s, "refused")[0] as { why: string }).why, "busy");
    assert.ok(a.s.pages.has(PAGE), "the subscription stays");
    a.m = (of(a.s, "refused")[0] as { m: number }).m;
    w.edits.receive(a.s, { ...letter(a), n: a.n }, 100);
    await until(() => of(a.s, "closed").length === 1);
    assert.deepEqual(of(a.s, "closed").map((m) => m.why), ["gone"]);
    assert.ok(!a.s.pages.has(PAGE));
    await w.rooms.stop();
  });
});

/** Holds the campaign's executor with a task of its own, as a long recheck does, until the answer's call. */
async function held(w: Awaited<ReturnType<typeof wired>>): Promise<() => void> {
  let release: (() => void) | null = null;
  w.executors.queue(CAMPAIGN, SYSTEM, 0, (done) => (release = done));
  await until(() => release !== null);
  return release!;
}

/** Lets every task that can run do so. */
async function settle(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A letter typed at the end of the body's first line of `tab`, as the difference a tab sends for it. */
function appended(tab: Y.Doc, words: string): string {
  const sv = Y.encodeStateVector(tab);
  const text = (tab.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  text.insert(text.length, words);
  return Buffer.from(Y.encodeStateAsUpdate(tab, sv)).toString("base64");
}

type Answer = { t: string; n?: number; why?: string; m?: number; retry?: number };

/**
 * A model of the tab's side of an edit told to wait, by a rule of its own: each change sent under a new number, a
 * `busy` taking the edit it answers and every one sent after it under an older mode number than the `busy`'s for void,
 * and nothing sent again until the wait is over and every edit sent before the first `busy` under a newer number is
 * answered. The tab voids every later edit, and only for a `busy` under a number newer than its own, which under the
 * server's numbers comes to the same (FABLE-19). It counts an edit the room took after the tab gave it up, and one
 * taken after an edit it was sent after was told to wait under a newer number.
 */
class WaitingTab {
  readonly works: Array<{ update: string; n: number | null; accepted: boolean }> = [];
  readonly #sent = new Map<number, { work: WaitingTab["works"][number]; m: number }>();
  readonly #busys: Array<{ n: number; m: number }> = [];
  m: number;
  n = 0;
  sends = 0;
  givenUp = 0;
  overtook = 0;
  #sentBefore = 0;
  #until: number | null = null;
  readonly #send: (edit: EditMessage) => void;
  readonly #history: string;

  constructor(opened: { m: number; history: string }, send: (edit: EditMessage) => void) {
    this.m = opened.m;
    this.#history = opened.history;
    this.#send = send;
  }

  get drained(): boolean {
    return this.works.every((w) => w.accepted);
  }

  type(update: string): void {
    this.works.push({ update, n: null, accepted: false });
    this.flush();
  }

  flush(): void {
    while (this.#until === null) {
      if (this.works.some((w) => w.n !== null && w.n <= this.#sentBefore && !w.accepted)) return;
      const work = this.works.find((w) => w.n === null && !w.accepted);
      if (work === undefined) return;
      work.n = ++this.n;
      this.#sent.set(work.n, { work, m: this.m });
      this.sends++;
      this.#send({ t: "edit", page: PAGE, n: work.n, m: this.m, seen: 0, typed: true, parts: [{ doc: "body", history: this.#history, update: work.update }] });
    }
  }

  answer(msg: Answer, now: number): void {
    if (msg.t === "accepted") {
      const sent = this.#sent.get(msg.n!)!;
      if (sent.work.n !== msg.n) this.givenUp++;
      if (this.#busys.some((b) => b.m > sent.m && msg.n! > b.n)) this.overtook++;
      sent.work.accepted = true;
      this.flush();
    } else if (msg.t === "refused" && msg.why === "busy") {
      this.#busys.push({ n: msg.n!, m: msg.m! });
      if (msg.m! > this.m) [this.m, this.#sentBefore] = [msg.m!, this.n];
      const again = this.works.filter((w) => w.n === msg.n || (w.n !== null && w.n > msg.n! && this.#sent.get(w.n)!.m < msg.m!));
      if (again.length === 0) return;
      for (const work of again) work.n = null;
      this.#until = now + msg.retry! * 1000;
    }
  }

  tick(now: number): void {
    if (this.#until !== null && now >= this.#until) {
      this.#until = null;
      this.flush();
    }
  }
}

describe("a room's editors, counted once what a load lost has ended (OPUS-16, FABLE-15)", () => {
  // The first open reads and loads revision 1, and the room goes. The next load takes a save's revision 2, and the
  // access read again after it a third revision, or the page gone.
  test("a socket that held the page in edit mode and opens it again at a revision that moved twice leaves the room it loaded to unload after its leaving time", async () => {
    const w = await wired(undefined, { leftMs: 200, reads: [{ rev: 1 }, { rev: 1 }, { rev: 3 }], loadRevs: [1, 2] });
    const a = await w.opened("dm");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    w.pages.open(a.s, PAGE, null, 2, 10);
    await until(() => of(a.s, "closed").length === 1);
    assert.deepEqual(of(a.s, "closed").map((m) => m.why), ["busy"]);
    assert.ok(!a.s.pages.has(PAGE));
    assert.notEqual(w.rooms.get(CAMPAIGN, PAGE), null, "loaded");
    await until(() => w.rooms.get(CAMPAIGN, PAGE) === null);
    await w.rooms.stop();
  });

  test("an edit whose load reads the page gone after its revision moved leaves the room it loaded to unload after its leaving time", async () => {
    const w = await wired(undefined, { leftMs: 200, reads: [{ rev: 1 }, { rev: 1 }, null], loadRevs: [1, 2] });
    const a = await w.opened("dm");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "closed").length === 1);
    assert.deepEqual(of(a.s, "closed").map((m) => m.why), ["gone"]);
    assert.notEqual(w.rooms.get(CAMPAIGN, PAGE), null, "loaded");
    await until(() => w.rooms.get(CAMPAIGN, PAGE) === null);
    await w.rooms.stop();
  });
});

describe("an edit whose load reads that its viewer no longer writes the page (section 5.8, OPUS-17)", () => {
  test("answers read_only at its turn, where the load found nothing to build", async () => {
    const w = await wired(undefined, { reads: [{ rev: 1 }, { edit: false, why: "role" }] });
    const a = await w.opened("dm");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.deepEqual(of(a.s, "refused").map((m) => m.why), ["read_only"]);
    assert.deepEqual(of(a.s, "accepted"), []);
    assert.equal(w.rooms.get(CAMPAIGN, PAGE), null, "no room loaded for a reader");
    await w.rooms.stop();
  });

  test("answers read_only at its turn where the load built the body anew and its access, read again for that, turned the subscription to read mode, nothing taken", async () => {
    const w = await wired(undefined, { reloads: ["rebuild"], reads: [{ rev: 1 }, { rev: 1 }, { edit: false, why: "role" }] });
    const a = await w.opened("dm");
    w.rooms.unload(CAMPAIGN, PAGE, "idle");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.deepEqual(of(a.s, "mode").map((m) => m.mode), ["read"]);
    assert.deepEqual(of(a.s, "refused").map((m) => m.why), ["read_only"]);
    assert.doesNotMatch(w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON(), /AHarbor/);
    await w.rooms.stop();
  });
});

describe("an edit told to wait, and the edits around it (OPUS-3, FABLE-3, OPUS-11, OPUS-12)", () => {
  test("three edits in one read, the third past the edit rate: the two queued ahead of its busy are taken", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    for (let i = 0; i < 58; i++) w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 58);
    const release = await held(w);
    for (let i = 0; i < 3; i++) w.edits.receive(a.s, letter(a), 100);
    assert.deepEqual(of(a.s, "refused").map((m) => [m.n, m.why, m.retry]), [[61, "busy", EDIT_RATE_RETRY_S]]);
    release();
    await until(() => of(a.s, "accepted").length === 60);
    assert.deepEqual(of(a.s, "accepted").slice(-2).map((m) => m.n), [59, 60]);
    assert.equal(of(a.s, "refused").length, 1);
    await w.rooms.stop();
  });

  test("two raises between an edit and its turn: the edits queued behind a turn's busy answer busy under its number and wait, and those sent again after it are taken in order", async () => {
    let noConnection = 1;
    const w = await wired(async () => {
      if (noConnection-- > 0) throw new PoolBusy("in_use", false, new Error("no connection"));
      return { plans: new Map(), at: "2027-01-01 10:00:00+00" };
    });
    const a = await w.opened("dm");
    const works = ["a", "b", "c"].map((c) => appended(a.tab, c));
    const edit = (n: number, m: number, update: string): EditMessage => ({ t: "edit", page: PAGE, n, m, seen: 0, typed: true, parts: [{ doc: "body", history: a.history, update }] });
    const releaseFirst = await held(w);
    for (const [i, update] of works.entries()) w.edits.receive(a.s, edit(i + 1, a.m, update), 100);
    // Another account's long task takes the turn after the first edit's, which meets no free connection.
    let releaseSecond: (() => void) | null = null;
    w.executors.queue(CAMPAIGN, SYSTEM, 0, (done) => (releaseSecond = done));
    releaseFirst();
    await until(() => releaseSecond !== null);
    const raised = of(a.s, "refused")[0] as Answer;
    assert.deepEqual([raised.n, raised.retry], [1, BUSY_RETRY_S]);
    // The tab sends the first edit's change and the next again under the new number, and the third meets a busy as it
    // arrives, which raises the number once more.
    w.edits.receive(a.s, edit(4, raised.m!, works[0]!), 100);
    w.edits.receive(a.s, edit(5, raised.m!, works[1]!), 100);
    w.allowances.charge("dm", 20_000);
    w.edits.receive(a.s, edit(6, raised.m!, works[2]!), 100);
    w.allowances.charge("dm", -30_000);
    const atArrival = of(a.s, "refused")[1] as Answer;
    assert.equal(atArrival.n, 6);
    assert.ok(atArrival.m! > raised.m!);
    releaseSecond!();
    await until(() => of(a.s, "accepted").length === 2);
    const after = a.s.ws.sent.filter((m) => m.t === "accepted" || m.t === "refused").slice(2) as Answer[];
    assert.deepEqual(
      after.map((m) => [m.t, m.n, m.m, m.retry]),
      [
        ["refused", 2, raised.m, BUSY_RETRY_S],
        ["refused", 3, raised.m, BUSY_RETRY_S],
        ["accepted", 4, undefined, undefined],
        ["accepted", 5, undefined, undefined],
      ],
      "the turn's number and wait, never the arrival's newer one, which would void the edits the tab sent again",
    );
    assert.match(w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON(), /Harbor lightsab</);
    await w.rooms.stop();
  });

  test("a letter queued ahead of a first piece refused stale as it arrives is taken, and what arrives after the refusal is dropped", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const release = await held(w);
    w.edits.receive(a.s, letter(a), 100);
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: 2, m: a.m, piece: { i: 0, of: 2 }, histories: { body: "00000000-0000-4000-8000-0000000000e9" }, slice: "{".padEnd(EDIT_SLICE_MAX, " ") }, 100);
    a.n = 2;
    w.edits.receive(a.s, letter(a), 100);
    release();
    await until(() => of(a.s, "accepted").length === 1);
    await settle();
    assert.deepEqual(a.s.ws.sent.filter((m) => m.t === "accepted" || m.t === "refused").map((m) => [m.t, m.n, m.why]), [
      ["refused", 2, "stale"],
      ["accepted", 1, undefined],
    ]);
    await w.rooms.stop();
  });

  test("a refusal at an edit's turn drops the edits queued behind it, unanswered", async () => {
    let first = true;
    const w = await wired(async () => {
      if (first) return ((first = false), "invalid");
      return { plans: new Map(), at: "2027-01-01 10:00:00+00" };
    });
    const a = await w.opened("dm");
    const release = await held(w);
    w.edits.receive(a.s, letter(a), 100);
    w.edits.receive(a.s, letter(a), 100);
    release();
    await until(() => of(a.s, "refused").length === 1);
    await settle();
    assert.deepEqual(a.s.ws.sent.filter((m) => m.t === "accepted" || m.t === "refused").map((m) => [m.t, m.n, m.why]), [["refused", 1, "invalid"]]);
    await w.rooms.stop();
  });

  test("200 edits typed through a stall, then one busy at the first edit's turn: every one goes in", async () => {
    let noConnection = 1;
    const w = await wired(async () => {
      if (noConnection-- > 0) throw new PoolBusy("in_use", false, new Error("no connection"));
      return { plans: new Map(), at: "2027-01-01 10:00:00+00" };
    });
    const a = await w.opened("dm");
    const tab = new WaitingTab(a, (edit) => w.edits.receive(a.s, edit, 200));
    const release = await held(w);
    // One letter each 100 ms, none answered while the executor stands.
    for (let i = 0; i < 200; i++) {
      tab.type(appended(a.tab, "x"));
      w.clock.now += 100;
    }
    release();
    let read = 0;
    const began = w.clock.now;
    while (!tab.drained && w.clock.now - began < 60_000 && a.s.closes.length === 0) {
      await settle();
      for (; read < a.s.ws.sent.length; read++) tab.answer(a.s.ws.sent[read] as Answer, w.clock.now);
      w.clock.now += 100;
      tab.tick(w.clock.now);
    }
    assert.deepEqual(a.s.closes, []);
    assert.ok(tab.drained, `${tab.works.filter((x) => x.accepted).length} of 200 taken after 60 seconds`);
    assert.deepEqual([tab.givenUp, tab.overtook], [0, 0]);
    assert.equal(w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON(), a.tab.getXmlFragment(BODY_FRAGMENT).toJSON());
    await w.rooms.stop();
  });

  test("property: a tab typing through stalls and busys of every kind drains, no edit taken after the tab gave it up or ahead of one told to wait", async () => {
    // Each step is 100 ms, in which the tab types up to two letters. A turn meets no free connection, the allowance is
    // overdrawn, a long task starts holding the executor, or the one holding it ends, each at random, so edits pile up
    // past the edit rate's burst, and a turn's busy and an arrival's follow each other while edits wait.
    const step = fc.record({ letters: fc.integer({ min: 0, max: 2 }), connection: fc.nat(19), allowance: fc.nat(19), stall: fc.nat(9), ends: fc.nat(24) });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 50, maxLength: 250 }), async (steps) => {
        let noConnection = 0;
        const w = await wired(async () => {
          if (noConnection > 0) {
            noConnection--;
            throw new PoolBusy("in_use", false, new Error("no connection"));
          }
          return { plans: new Map(), at: "2027-01-01 10:00:00+00" };
        });
        const a = await w.opened("dm");
        const tab = new WaitingTab(a, (edit) => w.edits.receive(a.s, edit, 200));
        let release: (() => void) | null = null;
        let read = 0;
        let others: Answer[] = [];
        const pump = async () => {
          await settle(8);
          for (; read < a.s.ws.sent.length; read++) {
            const msg = a.s.ws.sent[read] as Answer;
            if (msg.t === "refused" && msg.why !== "busy") others.push(msg);
            tab.answer(msg, w.clock.now);
          }
          w.clock.now += 100;
          tab.tick(w.clock.now);
        };
        for (const [i, dice] of steps.entries()) {
          if (dice.connection === 0) noConnection = 1;
          // Overdrawn by 1 ms the allowance is whole again by the next step, so only what comes and runs in this one meets it.
          if (dice.allowance === 0) w.allowances.charge("dm", w.allowances.left("dm") + 1);
          if (dice.stall === 0 && release === null) release = await held(w);
          else if (dice.ends === 0 && release !== null) {
            const ends: () => void = release;
            release = null;
            ends();
          }
          for (let k = 0; k < dice.letters; k++) tab.type(appended(a.tab, String.fromCharCode(97 + ((i + k) % 26))));
          await pump();
        }
        (release as (() => void) | null)?.();
        const began = w.clock.now;
        while (!tab.drained && w.clock.now - began < 120_000 && a.s.closes.length === 0) await pump();
        const room = w.rooms.get(CAMPAIGN, PAGE)!.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON();
        await w.rooms.stop();
        assert.deepEqual([a.s.closes, others], [[], []]);
        assert.ok(tab.drained, "drained in 2 minutes");
        assert.deepEqual([tab.givenUp, tab.overtook], [0, 0]);
        assert.equal(room, a.tab.getXmlFragment(BODY_FRAGMENT).toJSON());
        others = [];
      }),
      { numRuns: 40, seed: 256 },
    );
  });
});

describe("an edit's bytes and its count against the edit rates (SOCKET-ASTRA-02, OPUS-13)", () => {
  test("an edit past the byte rate answers busy with the seconds until the bucket holds it", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    // One at a time, since an account's waiting input holds 2 MiB: the burst of 8 MiB, spent.
    for (let i = 1; i <= 8; i++) {
      w.edits.receive(a.s, letter(a), EDIT_BYTES_RATE.perSec);
      await until(() => of(a.s, "accepted").length === i);
    }
    w.edits.receive(a.s, letter(a), 1.9 * EDIT_BYTES_RATE.perSec);
    await until(() => of(a.s, "refused").length === 1);
    assert.deepEqual(of(a.s, "refused").map((m) => [m.n, m.why, m.retry]), [[9, "busy", 2]]);
    await w.rooms.stop();
  });

  test("large edits under a number a busy raised past still count toward abuse, and their socket is cut 4008", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    w.allowances.charge("dm", 20_000);
    w.edits.receive(a.s, letter(a), 100);
    w.allowances.charge("dm", -30_000);
    assert.equal((of(a.s, "refused")[0] as Answer).why, "busy");
    // Four edits of 1 MiB a second under the old number, each answered busy with nothing queued: four times the byte rate.
    for (let ms = 0; ms < 12_000 && a.s.closes.length === 0; ms += 250) {
      w.clock.now = ms;
      w.edits.receive(a.s, letter(a), EDIT_BYTES_RATE.perSec);
    }
    assert.deepEqual(a.s.closes, [{ code: CLOSE.abuse, reason: "abuse" }]);
    assert.ok(w.clock.now >= 10_000, `cut at ${w.clock.now} ms, after 10 seconds past the rate`);
    await w.rooms.stop();
  });

  test("200 edits typed through a stall with little allowance left, each costing 25 ms: every one goes in and the socket is not cut, since only an admitted edit counts toward the edit rate", async (t) => {
    let noConnection = 1;
    const cpu = spentBy(t);
    const w = await wired(async (ask) => {
      if (noConnection-- > 0) throw new PoolBusy("in_use", false, new Error("no connection"));
      ask.clock.run(() => cpu.spend(25));
      return { plans: new Map(), at: "2027-01-01 10:00:00+00" };
    });
    const a = await w.opened("dm");
    const tab = new WaitingTab(a, (edit) => w.edits.receive(a.s, edit, 200));
    const release = await held(w);
    for (let i = 0; i < 200; i++) {
      tab.type(appended(a.tab, "x"));
      w.clock.now += 100;
    }
    w.allowances.charge("dm", w.allowances.left("dm") - 200);
    release();
    let read = 0;
    const began = w.clock.now;
    while (!tab.drained && w.clock.now - began < 120_000 && a.s.closes.length === 0) {
      await settle();
      for (; read < a.s.ws.sent.length; read++) tab.answer(a.s.ws.sent[read] as Answer, w.clock.now);
      w.clock.now += 100;
      tab.tick(w.clock.now);
    }
    assert.deepEqual(a.s.closes, []);
    assert.ok(tab.drained, `${tab.works.filter((x) => x.accepted).length} of 200 taken after 2 minutes`);
    assert.deepEqual([tab.givenUp, tab.overtook], [0, 0]);
    await w.rooms.stop();
  });
});

describe("a join in the way (OPUS-4, OPUS-14)", () => {
  test("at the server's bound the join of the account holding the most gives way to another's paste: its edit is answered busy once, as at arrival, and its later pieces dropped", async () => {
    const w = await wired(undefined, { joins: { server: 4 * EDIT_SLICE_MAX } });
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const piece = (t: { m: number; n: number; history: string }, slices: string[], i: number) => ({ t: "edit" as const, page: PAGE, n: t.n, m: t.m, piece: { i, of: slices.length }, ...(i === 0 ? { histories: { body: t.history } } : {}), slice: slices[i]! });
    const long = slicesOf(letter(a, "word ".repeat(36_000)));
    const paste = slicesOf(letter(b, PASTE));
    assert.deepEqual([long.length, paste.length], [5, 2]);
    for (let i = 0; i < 3; i++) w.edits.receive(a.s, piece(a, long, i), 100);
    for (let i = 0; i < 2; i++) w.edits.receive(b.s, piece(b, paste, i), 100);
    await until(() => of(b.s, "accepted").length === 1);
    assert.deepEqual(of(a.s, "refused").map((m) => [m.n, m.why, m.retry]), [[a.n, "busy", BUSY_RETRY_S]]);
    assert.ok((of(a.s, "refused")[0] as Answer).m! > a.m, "raised as a busy at arrival raises it");
    for (let i = 3; i < 5; i++) w.edits.receive(a.s, piece(a, long, i), 100);
    await settle();
    assert.equal(of(a.s, "refused").length, 1, "its later pieces dropped, unanswered");
    assert.deepEqual([a.s.closes, b.s.closes], [[], []]);
    assert.equal(w.joins.total, 0);
    await w.rooms.stop();
  });

  test("at the server's bound a first piece its subscription refuses takes nothing, so no other join gives way to it, while one it admits does (FABLE-16)", async () => {
    const w = await wired(undefined, { joins: { server: 4 * EDIT_SLICE_MAX } });
    const a = await w.opened("dm");
    const piece = (t: { m: number; n: number; history: string }, slices: string[], i: number) => ({ t: "edit" as const, page: PAGE, n: t.n, m: t.m, piece: { i, of: slices.length }, ...(i === 0 ? { histories: { body: t.history } } : {}), slice: slices[i]! });
    const long = slicesOf(letter(a, "word ".repeat(36_000)));
    for (let i = 0; i < 4; i++) w.edits.receive(a.s, piece(a, long, i), 100);
    assert.equal(w.joins.total, 4 * EDIT_SLICE_MAX, "the bound met");
    const first = async (account: string) => {
      const t = await w.opened(account);
      return { t, msg: piece(t, slicesOf(letter(t, PASTE)), 0) };
    };
    const elsewhere = await first("dm2");
    w.edits.receive(elsewhere.t.s, { ...elsewhere.msg, page: "00000000-0000-4000-8000-0000000000ab" }, 100);
    const stale = await first("dm3");
    w.edits.receive(stale.t.s, { ...stale.msg, histories: { body: "00000000-0000-4000-8000-0000000000bf" } }, 100);
    const spent = await first("dm4");
    w.allowances.charge("dm4", 11_000);
    w.edits.receive(spent.t.s, spent.msg, 100);
    assert.deepEqual(
      [elsewhere, stale, spent].map(({ t }) => of(t.s, "refused").map((m) => m.why)),
      [[], ["stale"], ["busy"]],
      "a page the socket does not hold, another history, an allowance spent",
    );
    assert.deepEqual(of(a.s, "refused"), [], "dm's join kept");
    assert.equal(w.joins.total, 4 * EDIT_SLICE_MAX);
    const admitted = await first("dm5");
    w.edits.receive(admitted.t.s, admitted.msg, 100);
    assert.deepEqual(of(a.s, "refused").map((m) => m.why), ["busy"], "an admitted first piece makes it give way");
    await w.rooms.stop();
  });
});

describe("an edit in pieces on its account's time (OPUS-5)", () => {
  const piece = (t: { m: number; n: number; history: string }, slices: string[], i: number) => ({ t: "edit" as const, page: PAGE, n: t.n, m: t.m, piece: { i, of: slices.length }, ...(i === 0 ? { histories: { body: t.history } } : {}), slice: slices[i]! });

  test("an account past its allowance is answered busy at the first piece, with the allowance's wait, and keeps nothing of the edit", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    w.allowances.charge("dm", 11_000);
    const slices = slicesOf(letter(a, PASTE));
    // The wait as the piece arrives, asked before any of its work, as a whole edit's is before its task.
    const retry = w.allowances.retry("dm");
    w.edits.receive(a.s, piece(a, slices, 0), 100);
    assert.deepEqual(of(a.s, "refused").map((m) => [m.n, m.why, m.retry]), [[a.n, "busy", retry]]);
    assert.equal(w.joins.total, 0, "nothing kept");
    w.edits.receive(a.s, piece(a, slices, 1), 100);
    assert.equal(of(a.s, "refused").length, 1, "its later piece dropped, unanswered");
    await w.rooms.stop();
  });

  test("a joined text that is no edit is still charged to its account, and closes its socket 4003", async (t) => {
    let now = 0;
    useReadings({ cpu: () => (now += 5), wall: () => now });
    t.after(() => useReadings(null));
    const w = await wired();
    const a = await w.opened("dm");
    const slices = [`{"t":"edit"`.padEnd(EDIT_SLICE_MAX, " "), "}"];
    for (const i of [0, 1]) w.edits.receive(a.s, { t: "edit", page: PAGE, n: 1, m: a.m, piece: { i, of: 2 }, ...(i === 0 ? { histories: { body: a.history } } : {}), slice: slices[i]! }, 100);
    assert.deepEqual(a.s.closes.map((c) => c.code), [CLOSE.violation]);
    assert.ok(w.allowances.left("dm") < 10_000, `left ${w.allowances.left("dm")}`);
    await w.rooms.stop();
  });

  test("a join that drips in past three times the byte rate is cut 4008, its bytes counted as each piece comes", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    // Pieces of 48 KiB, 100 a second, 4.7 MiB, of joins whose first piece a busy refuses, so no edit joins.
    w.allowances.charge("dm", 30_000);
    const slices = slicesOf(letter(a, PASTE));
    for (let ms = 0; ms < 12_000 && a.s.closes.length === 0; ms += 10) {
      w.clock.now = ms;
      w.edits.receive(a.s, piece(a, slices, (ms / 10) % 2), EDIT_SLICE_MAX);
    }
    assert.deepEqual(a.s.closes, [{ code: CLOSE.abuse, reason: "abuse" }]);
    assert.ok(w.clock.now >= 10_000, `cut at ${w.clock.now} ms`);
    await w.rooms.stop();
  });
});

describe("the planning's clock (SOCKET-ASTRA-03, OPUS-9, FABLE-7)", () => {
  test("a planning past its clock answers invalid, and the account is charged the clock's time", async (t) => {
    const cpu = spentBy(t);
    const w = await wired(async (ask) =>
      ask.clock.run(() => {
        cpu.spend(6_000);
        throw new ApplyPastClock();
      }),
    );
    const a = await w.opened("dm");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.equal((of(a.s, "refused")[0] as Answer).why, "invalid");
    assert.deepEqual(a.s.closes, []);
    assert.ok(w.allowances.left("dm") <= 10_000 - 6_000, `${w.allowances.left("dm")} left`);
    await w.rooms.stop();
  });

  test("a planning that fails after it spent time is charged that time all the same", async (t) => {
    const cpu = spentBy(t);
    const w = await wired(async (ask) =>
      ask.clock.run(() => {
        cpu.spend(3_000);
        throw new PoolBusy("in_use", false, new Error("no connection"));
      }),
    );
    const a = await w.opened("dm");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "refused").length === 1);
    assert.equal((of(a.s, "refused")[0] as Answer).why, "busy");
    assert.ok(w.allowances.left("dm") <= 10_000 - 3_000, `${w.allowances.left("dm")} left`);
    await w.rooms.stop();
  });
});

/** What turning `tab`'s body into `next` writes, as the difference its tab sends, applied to `tab` too. */
function rewritten(tab: Y.Doc, next: BodyJson): string {
  const fragment = tab.getXmlFragment(BODY_FRAGMENT);
  const { meta } = initProseMirrorDoc(fragment, editorSchema);
  const sv = Y.encodeStateVector(tab);
  updateYFragment(tab, fragment, editorSchema.nodeFromJSON(next), meta);
  return Buffer.from(Y.encodeStateAsUpdate(tab, sv)).toString("base64");
}

type J = Record<string, unknown>;
const words = (text: string): J => ({ type: "text", text });
const p = (...content: J[]): J => ({ type: "paragraph", content });
const li = (...content: J[]): J => ({ type: "listItem", content });
const ul = (...content: J[]): J => ({ type: "bulletList", content });
const doc = (...content: J[]): BodyJson => ({ type: "doc", content }) as BodyJson;
const IMAGE = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const HANDLE = "00000000-0000-4000-8000-0000000000d1";

describe("what the wiring decides of an edit (OPUS-6, FABLE-10)", () => {
  test("an edit that changes nothing is relayed to nobody, and answers stored where nothing it names is unstored, whatever a secret its sender does not read holds", async () => {
    const w = await wired(undefined, { secret: true, blind: "dm2" });
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const nothing = (t: { n: number; m: number; history: string }): EditMessage => ({ t: "edit", page: PAGE, n: ++t.n, m: t.m, seen: 0, parts: [{ doc: "body", history: t.history, update: "AAA=" }] });
    w.edits.receive(b.s, nothing(b), 100);
    await until(() => of(b.s, "accepted").length === 1);
    assert.equal((of(b.s, "accepted")[0] as { stored?: boolean }).stored, true);
    assert.deepEqual([of(a.s, "update"), of(b.s, "update")], [[], []], "nothing relayed");
    // A letter in the secret leaves it unstored, which the body's reader may not learn.
    const opened = of(a.s, "opened")[0] as { secrets: Array<{ history: string; state: string }> };
    const secret = new Y.Doc({ gc: true });
    secret.clientID = 201;
    Y.applyUpdate(secret, Buffer.from(opened.secrets[0]!.state, "base64"));
    const sv = Y.encodeStateVector(secret);
    ((secret.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x");
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: ++a.n, m: a.m, seen: 0, parts: [{ doc: SECRET, history: opened.secrets[0]!.history, update: Buffer.from(Y.encodeStateAsUpdate(secret, sv)).toString("base64") }] }, 100);
    await until(() => of(a.s, "accepted").length === 1);
    w.edits.receive(b.s, nothing(b), 100);
    await until(() => of(b.s, "accepted").length === 2);
    assert.equal((of(b.s, "accepted")[1] as { stored?: boolean }).stored, true, "the secret's state tells the body's reader nothing");
    // Once the body holds a change no store took, the same answers without it.
    w.edits.receive(b.s, letter(b), 100);
    await until(() => of(b.s, "accepted").length === 3);
    w.edits.receive(b.s, nothing(b), 100);
    await until(() => of(b.s, "accepted").length === 4);
    assert.equal((of(b.s, "accepted")[3] as { stored?: boolean }).stored, undefined);
    await w.rooms.stop();
  });

  test("a subscription's count of a document moves with the relay it is sent", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const room = w.rooms.get(CAMPAIGN, PAGE)!;
    const before = b.s.pages.get(PAGE)!.sent.get("body")!.changes;
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(b.s, "update").length === 1);
    const now = w.pages.countsOf(room, ["body"]).get("body");
    assert.notEqual(now, before, "the letter moved the room's count");
    for (const t of [a, b]) assert.equal(t.s.pages.get(PAGE)!.sent.get("body")!.changes, now);
    await w.rooms.stop();
  });

  test("an edit that adds an image stores its document at once, and a letter does not", async (t) => {
    const w = await wired(undefined, { body: doc(p(words("Harbor")), ul(li(p(words("one"))))) });
    const accepted = t.mock.method(w.rooms, "accepted");
    const a = await w.opened("dm");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 1);
    const imaged = doc(p(words("AHarbor")), ul(li(p(words("one")), { type: "image", attrs: { asset: IMAGE, alt: "" } })));
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: ++a.n, m: a.m, seen: 1, parts: [{ doc: "body", history: a.history, update: rewritten(a.tab, imaged) }] }, 100);
    await until(() => of(a.s, "accepted").length === 2);
    const urgent = accepted.mock.calls.map((c) => c.arguments[1].docs.get("body")?.urgent);
    assert.deepEqual(urgent, [false, true]);
    await w.rooms.stop();
  });

  test("what the corrections removed from the edit goes to its sender alone", async () => {
    const w = await wired(async () => ({ plans: new Map([["body", { dropMentions: new Set([HANDLE]) }]]), at: "2027-01-01 10:00:00+00" }));
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const mentioned = doc(p(words("Harbor lights "), { type: "pageMention", attrs: { link: HANDLE, text: "Keep" } }), p(words("Dock")));
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: ++a.n, m: a.m, seen: 0, parts: [{ doc: "body", history: a.history, update: rewritten(a.tab, mentioned) }] }, 100);
    await until(() => of(a.s, "accepted").length === 1 && of(b.s, "update").length === 1);
    assert.deepEqual((of(a.s, "update")[0] as { removed?: unknown }).removed, { handles: [HANDLE], images: [] });
    assert.equal((of(b.s, "update")[0] as { removed?: unknown }).removed, undefined);
    await w.rooms.stop();
  });

  test("a copy's edit that deletes a line another typed into since its base is answered with that line, and its words reach every holder as unseen", async () => {
    const w = await wired(undefined, { body: doc(p(words("head")), ul(li(p(words("one"))), li(p(words("two"))))) });
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const base = Buffer.from(Y.encodeSnapshot(Y.snapshot(a.tab))).toString("base64");
    // Another's letter in the second item, which the copy never saw.
    const typed = (b.tab.getXmlFragment(BODY_FRAGMENT).get(1) as Y.XmlElement).get(1) as Y.XmlElement;
    const sv = Y.encodeStateVector(b.tab);
    ((typed.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(3, "X");
    w.edits.receive(b.s, { t: "edit", page: PAGE, n: ++b.n, m: b.m, seen: 0, typed: true, parts: [{ doc: "body", history: b.history, update: Buffer.from(Y.encodeStateAsUpdate(b.tab, sv)).toString("base64") }] }, 100);
    await until(() => of(a.s, "update").length === 1);
    const removal = Buffer.from(rewritten(a.tab, doc(p(words("head")), ul(li(p(words("one")))))), "base64");
    const own = Buffer.from(Y.encodeSnapshot(Y.createSnapshot(Y.decodeUpdate(removal).ds, new Map()))).toString("base64");
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: ++a.n, m: a.m, rev: 1, base: { body: base }, own: { body: own }, streams: [], parts: [{ doc: "body", history: a.history, update: removal.toString("base64") }] }, 100);
    await until(() => of(a.s, "accepted").length === 1);
    assert.deepEqual((of(a.s, "accepted")[0] as { blocks?: unknown }).blocks, { body: [p(words("twoX"))] });
    for (const t of [a, b]) assert.ok("unseen" in (of(t.s, "update").at(-1) as object), "the words gone, to each holder");
    await w.rooms.stop();
  });

  test("an account's edit rate holds across its sockets", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const again = await w.opened("dm");
    for (let i = 0; i < 60; i++) w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 60);
    w.edits.receive(again.s, letter(again), 100);
    assert.deepEqual(of(again.s, "refused").map((m) => [m.why, m.retry]), [["busy", EDIT_RATE_RETRY_S]]);
    await w.rooms.stop();
  });
});

describe("what the wiring keeps goes when nothing needs it (OPUS-8, FABLE-11)", () => {
  test("an account's edit rates go once they owe nothing, swept as a new account's are made", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 1);
    assert.equal(w.edits.accountGates, 1);
    w.clock.now = 10_000;
    w.edits.receive(b.s, letter(b), 100);
    await until(() => of(b.s, "accepted").length === 1);
    assert.equal(w.edits.accountGates, 1, "the first account's, owing nothing, went");
    await w.rooms.stop();
  });

  test("an account's gate that counted pieces in the second under way stays as another's is made, so its sockets' pieces together past three times the byte rate are cut 4008 (SOCKET-ASTRA-04, FABLE-17)", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const again = await w.opened("dm");
    const b = await w.opened("dm2");
    const piece = (t: { m: number; n: number; history: string }, slices: string[], i: number) => ({ t: "edit" as const, page: PAGE, n: t.n, m: t.m, piece: { i, of: slices.length }, ...(i === 0 ? { histories: { body: t.history } } : {}), slice: slices[i]! });
    // Joins whose first piece a busy refuses, so none joins. Each of dm's sockets sends 40 pieces of 48 KiB a second,
    // below three times the byte rate alone and past it together, and dm2 makes its gate anew between every two of them.
    for (const account of ["dm", "dm2"]) w.allowances.charge(account, 30_000);
    const slices = slicesOf(letter(a, PASTE));
    const other = slicesOf(letter(b, PASTE));
    const sent = (t: typeof a, bytes: number, parts: string[], step: number) => w.edits.receive(t.s, piece(t, parts, step % 2), bytes);
    for (let step = 0; w.clock.now < 12_000 && a.s.closes.length + again.s.closes.length === 0; step++) {
      w.clock.now = step * 25;
      sent(a, EDIT_SLICE_MAX, slices, step);
      sent(b, 100, other, 0);
      w.clock.now += 12;
      sent(again, EDIT_SLICE_MAX, slices, step);
      sent(b, 100, other, 1);
    }
    const closes = [...a.s.closes, ...again.s.closes];
    assert.ok(closes.length > 0 && closes.every((c) => c.code === CLOSE.abuse), JSON.stringify(closes));
    assert.ok(w.clock.now >= 10_000, `cut at ${w.clock.now} ms`);
    assert.deepEqual(b.s.closes, []);
    await w.rooms.stop();
  });

  test("a tab's number in a room is its socket's, and never drawn twice in the room, a tab that opens again on a new socket included", async (t) => {
    const w = await wired();
    const checks = t.mock.method(w.door, "check");
    const a = await w.opened("dm");
    const b = await w.opened("dm2");
    const again = await w.opened("dm", a.s.tab!);
    for (const [i, x] of [a, b, a, again].entries()) {
      w.edits.receive(x.s, letter(x), 100);
      await until(() => checks.mock.callCount() === i + 1);
    }
    assert.deepEqual(checks.mock.calls.map((c) => (c.arguments[2] as { from: number }).from), [1, 2, 1, 3]);
    await w.rooms.stop();
  });
});
