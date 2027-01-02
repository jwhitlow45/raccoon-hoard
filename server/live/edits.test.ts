import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import type { WebSocket } from "ws";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { CLOSE } from "#shared/live/limits.ts";
import type { EditMessage } from "#shared/live/messages.ts";
import type { LiveAccess } from "../pages/project.ts";
import { PoolBusy } from "../db.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { Allowances } from "./budgets.ts";
import { SendBuffers } from "./deliver.ts";
import { EditDoor } from "./door.ts";
import { JoinBytes } from "./editFrames.ts";
import { LiveEdits, type Planned } from "./edits.ts";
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
async function wired(plan: () => Promise<Planned> = async () => ({ plans: new Map(), at: "2027-01-01 10:00:00+00", ms: 0 }), opts: { secret?: boolean; blind?: string; reloads?: Array<"busy" | "gone" | "rebuild"> } = {}) {
  const executors = new Executors();
  const log = { warn: () => undefined, error: () => undefined, info: () => undefined };
  let pages: LivePages | null = null;
  // The page as stored, which each load builds the same, so the access table can name its secret before any load.
  const built = () => {
    const body = buildDocument({ type: "doc", content: [paragraph("Harbor lights"), paragraph("Dock")] } as BodyJson, 2 ** 28 + 1);
    const secrets = new Map<string, RoomSecret>();
    if (opts.secret === true) {
      const ydoc = buildDocument({ type: "doc", content: [paragraph("Vault")] } as BodyJson, 2 ** 28 + 2);
      secrets.set(SECRET, { ydoc, history: "00000000-0000-4000-8000-0000000000b1", storedSv: Y.encodeStateVector(ydoc), anchor: anchorsIn(body, [{ id: SECRET, at: 1 }]).get(SECRET)!, place: 0 });
    }
    return { body, secrets };
  };
  const stored = built();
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
      return { room, changed: new Set(), rev: 1 };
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
  });
  const door = new EditDoor({ rooms, log });
  const sockets: FakeSocket[] = [];
  const buffers = new SendBuffers();
  pages = new LivePages({
    door,
    read: async (_c, viewer, ids, factsFor) => {
      // The account `blind` names reads the body alone.
      const reads = [...stored.secrets].filter(() => viewer.account !== opts.blind);
      const secrets = reads.map(([id, x]) => ({ id, anchor: Buffer.from(x.anchor).toString("base64") }));
      const histories = { body: bodyHistory, secrets: new Map(reads.map(([id, x]) => [id, x.history] as const)) };
      const access = new Map(ids.map((id) => [id, { ...WRITES, secrets, histories } as LiveAccess] as const));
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
  const allowances = new Allowances(() => 0);
  const joins = new JoinBytes();
  const edits = new LiveEdits({ rooms, door, pages, plan, allowances, joins, buffers, log, close: (s, code, reason) => (s as FakeSocket).closes.push({ code, reason }), abuse: (s) => (s as FakeSocket).closes.push({ code: CLOSE.abuse, reason: "abuse" }), now: () => 0 });
  /** A socket of `account` with the page open in edit mode, and its tab's copy of the body. */
  const opened = async (account: string) => {
    const s = socket(account, sockets.length);
    sockets.push(s);
    pages!.open(s, PAGE, null, 1, 10);
    await until(() => s.ws.sent.some((m) => m.t === "opened"));
    const msg = s.ws.sent.find((m) => m.t === "opened")! as { m: number; body: { history: string; state: string } };
    const tab = new Y.Doc({ gc: true });
    tab.clientID = 100 + sockets.length;
    Y.applyUpdate(tab, Buffer.from(msg.body.state, "base64"));
    return { s, tab, m: msg.m, history: msg.body.history, n: 0 };
  };
  return { rooms, door, pages, edits, executors, allowances, joins, opened };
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
    const whole = JSON.stringify(letter(a, "word "));
    const half = Math.ceil(whole.length / 2);
    const slices = [whole.slice(0, half), whole.slice(half)];
    for (const [i, slice] of slices.entries()) w.edits.receive(a.s, { t: "edit", page: PAGE, n: a.n, m: a.m, piece: { i, of: 2 }, ...(i === 0 ? { histories: { body: a.history } } : {}), slice }, 100);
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
    w.door.take = async (ticket, numbers) => {
      await new Promise((resolve) => setImmediate(resolve));
      w.pages.close(b.s, PAGE, 10);
      await new Promise((resolve) => setImmediate(resolve));
      return take(ticket, numbers);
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

  test("the account is charged the planning's thread time with the rest of the edit's work", async () => {
    const w = await wired(async () => ({ plans: new Map(), at: "2027-01-01 10:00:00+00", ms: 12_000 }));
    const a = await w.opened("dm");
    w.edits.receive(a.s, letter(a), 100);
    await until(() => of(a.s, "accepted").length === 1);
    assert.ok(w.allowances.left("dm") <= 10_000 - 12_000, `${w.allowances.left("dm")} left`);
    await w.rooms.stop();
  });

  test("an edit in pieces whose first piece names another history than its subscription holds answers stale at once, and keeps nothing of it", async () => {
    const w = await wired();
    const a = await w.opened("dm");
    const whole = JSON.stringify(letter(a, "word "));
    const half = Math.ceil(whole.length / 2);
    const other = "00000000-0000-4000-8000-0000000000e9";
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: a.n, m: a.m, piece: { i: 0, of: 2 }, histories: { body: other }, slice: whole.slice(0, half) }, 100);
    assert.deepEqual(of(a.s, "refused").map((m) => m.why), ["stale"]);
    assert.equal(w.joins.total, 0, "nothing kept");
    w.edits.receive(a.s, { t: "edit", page: PAGE, n: a.n, m: a.m, piece: { i: 1, of: 2 }, slice: whole.slice(half) }, 100);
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
