import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import * as Y from "yjs";
import { CLOSE } from "#shared/live/limits.ts";
import { EDIT_SLICE_MAX } from "#shared/live/messages.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, openSocket, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { freshIp, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { LogCapture } from "../testing.ts";
import { SYSTEM } from "./executor.ts";
import { liveOf } from "./socket.ts";

/**
 * The edit's wiring over real sockets (docs/design/m5-coediting.md, sections 5.5 and 5.6): an edit taken into its
 * room, relayed numbered to every holder and answered, whole and in pieces, no edit overtaking one told to wait, and
 * the edits the room does not take yet closing the socket as every edit did.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();
const opened: TestSocket[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, live: { edits: true, rooms: { leftMs: 300 }, checkMs: 3_600_000 } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const s of opened.splice(0)) s.ws.terminate();
  await until("every socket closed", () => liveOf(app).sockets.size === 0);
  await until("every room unloaded", () => liveOf(app).rooms.size === 0);
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

const text = (t: string) => ({ type: "text", text: t });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", content });

type World = { campaign: string; page: string; dm: TestSession; dm2: TestSession; player: TestSession };

async function world(body: unknown = doc(paragraph(text("Harbor lights")))): Promise<World> {
  const [dm, dm2, player] = [await signedIn(owner), await signedIn(owner), await signedIn(owner)];
  const campaign = await seedCampaign(owner, [
    [dm.account, "dm"],
    [dm2.account, "dm"],
    [player.account, "player"],
  ]);
  const page = await insertPage(owner, { campaign, audience: "party", body });
  return { campaign, page, dm, dm2, player };
}

/** A tab on the page: its socket, the body as it opened it, and its mode number. */
type Tab = { s: TestSocket; body: Y.Doc; history: string; m: number; n: number; seen: number };

async function tabOn(w: World, who: TestSession, client: number): Promise<Tab> {
  const s = await openSocket({ port, campaign: w.campaign, cookie: who.cookie, headers: { "cf-connecting-ip": freshIp() } });
  opened.push(s);
  await s.hello(who);
  const o = s.open(w.page);
  await until("opened", () => s.messages.some((m) => m.t === "opened" && m.o === o));
  const msg = s.messages.find((m) => m.t === "opened" && m.o === o)! as { m: number; body: { history: string; state: string } };
  const body = new Y.Doc({ gc: true });
  body.clientID = client;
  Y.applyUpdate(body, Buffer.from(msg.body.state, "base64"));
  return { s, body, history: msg.body.history, m: msg.m, n: 0, seen: 0 };
}

/** What `change` writes into the tab's body, as the update the tab sends. */
function typed(tab: Tab, change: (fragment: Y.XmlFragment) => void): string {
  const sv = Y.encodeStateVector(tab.body);
  change(tab.body.getXmlFragment(BODY_FRAGMENT));
  return Buffer.from(Y.encodeStateAsUpdate(tab.body, sv)).toString("base64");
}

const letters = (at: number, words: string) => (f: Y.XmlFragment) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(at, words);

function editOf(w: World, tab: Tab, update: string, more: Record<string, unknown> = {}) {
  return { t: "edit", page: w.page, n: ++tab.n, m: tab.m, seen: tab.seen, typed: true, parts: [{ doc: "body", history: tab.history, update }], ...more };
}

/** The room's body as text. */
function roomText(w: World): string {
  const room = liveOf(app).rooms.get(w.campaign, w.page)!;
  return room.body.ydoc.getXmlFragment(BODY_FRAGMENT).toJSON();
}

const of = (s: TestSocket, t: string) => s.messages.filter((m) => m.t === t);

/** An account's allowance spent past its end, as its other edits would spend it, and given back whole. */
const allowance = {
  short: (account: string) => liveOf(app).allowances.charge(account, 20_000),
  back: (account: string) => liveOf(app).allowances.charge(account, -30_000),
};

/** A ping answered, so the socket holds every message the server sent before it. */
async function settled(s: TestSocket): Promise<void> {
  const pongs = of(s, "pong").length;
  s.send({ t: "ping" });
  await until("the pong", () => of(s, "pong").length > pongs);
}

describe("an edit taken, relayed and answered", () => {
  test("a letter typed is taken into the room, relayed numbered to every holder, and answered after its sender's own relay, and `stored` after both", async () => {
    const w = await world();
    const a = await tabOn(w, w.dm, 101);
    const b = await tabOn(w, w.dm2, 102);
    const reader = await tabOn(w, w.player, 103);
    a.s.send(editOf(w, a, typed(a, letters(0, "Old "))));
    await until("accepted", () => of(a.s, "accepted").length === 1);
    const order = a.s.messages.filter((m) => m.t === "update" || m.t === "accepted" || m.t === "stored").map((m) => m.t);
    assert.deepEqual(order.slice(0, 2), ["update", "accepted"], "the sender's relay before its answer");
    assert.equal(of(a.s, "update")[0]!.no, 1);
    assert.deepEqual(of(a.s, "update")[0]!.edits, [1], "the sender's relay names the edit it came from");
    assert.equal(of(a.s, "accepted")[0]!.n, 1);
    for (const x of [b, reader]) {
      await until("the relay", () => of(x.s, "update").some((m) => m.no === 1));
      const relay = of(x.s, "update").find((m) => m.no === 1)! as { parts: Array<{ doc: string; update: string }> };
      for (const part of relay.parts) Y.applyUpdate(x.body, Buffer.from(part.update, "base64"));
      assert.match(x.body.getXmlFragment(BODY_FRAGMENT).toJSON(), /Old Harbor lights/);
      assert.equal((relay as { edits?: unknown }).edits, undefined, "and nobody else's does");
    }
    assert.match(roomText(w), /Old Harbor lights/);
    await until("stored", () => of(a.s, "stored").length > 0);
    const after = a.s.messages.filter((m) => m.t === "update" || m.t === "accepted" || m.t === "stored").map((m) => m.t);
    assert.deepEqual(after.slice(0, 3), ["update", "accepted", "stored"]);
    // The next edit's relay is numbered 2 on each subscription.
    a.seen = 1;
    a.s.send(editOf(w, a, typed(a, letters(0, "The "))));
    await until("the second relay", () => of(b.s, "update").some((m) => m.no === 2));
    await until("the second answer", () => of(a.s, "accepted").length === 2);
  });

  test("a paste past one slice arrives whole in pieces, and two sockets' pieces interleave, each joined apart", async () => {
    const w = await world();
    const a = await tabOn(w, w.dm, 111);
    const b = await tabOn(w, w.dm2, 112);
    const pieces = (tab: Tab, words: string) => {
      const whole = JSON.stringify(editOf(w, tab, typed(tab, letters(0, words))));
      const slices: string[] = [];
      for (let at = 0; at < whole.length; at += EDIT_SLICE_MAX) slices.push(whole.slice(at, at + EDIT_SLICE_MAX));
      return slices.map((slice, i) => ({ t: "edit", page: w.page, n: tab.n, m: tab.m, piece: { i, of: slices.length }, ...(i === 0 ? { histories: { body: tab.history } } : {}), slice }));
    };
    const pa = pieces(a, `${"a".repeat(45_000)} `);
    const pb = pieces(b, `${"b".repeat(45_000)} `);
    assert.ok(pa.length >= 2 && pb.length >= 2);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      if (pa[i]) a.s.send(pa[i]);
      if (pb[i]) b.s.send(pb[i]);
    }
    await until("both answered", () => of(a.s, "accepted").length === 1 && of(b.s, "accepted").length === 1, 10_000);
    const room = roomText(w);
    assert.ok(room.includes("a".repeat(45_000)) && room.includes("b".repeat(45_000)), "both pastes stand in the room");
    assert.equal(liveOf(app).joins.total, 0, "the joins hold nothing once the tasks ran");
  });
});

describe("what each reader is told", () => {
  test("a relay names the words another's unseen deletion took only in the documents its reader reads, so a Player hears of the body's alone", async () => {
    const list = { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("Harbor"))] }, { type: "listItem", content: [paragraph(text("Dock"))] }] };
    const w = await world(doc(list, paragraph(text("End"))));
    const secretId = await insertSecret(owner, { campaign: w.campaign, page: w.page, at: 1, body: doc(paragraph(text("Vault")), paragraph(text("Key"))) });
    const a = await tabOn(w, w.dm, 181);
    const b = await tabOn(w, w.dm2, 182);
    const reader = await tabOn(w, w.player, 183);
    const secretOf = (tab: Tab) => {
      const opened = tab.s.messages.find((m) => m.t === "opened")! as { secrets: Array<{ id: string; history: string; state: string }> };
      const x = opened.secrets.find((y) => y.id === secretId)!;
      const ydoc = new Y.Doc({ gc: true });
      ydoc.clientID = tab.body.clientID;
      Y.applyUpdate(ydoc, Buffer.from(x.state, "base64"));
      return { ydoc, history: x.history };
    };
    const [sa, sb] = [secretOf(a), secretOf(b)];
    const change = (ydoc: Y.Doc, fn: (f: Y.XmlFragment) => void) => {
      const sv = Y.encodeStateVector(ydoc);
      fn(ydoc.getXmlFragment(BODY_FRAGMENT));
      return Buffer.from(Y.encodeStateAsUpdate(ydoc, sv)).toString("base64");
    };
    const firstText = (el: Y.XmlElement): Y.XmlText => {
      let at: Y.XmlElement = el;
      while (!(at.get(0) instanceof Y.XmlText)) at = at.get(0) as Y.XmlElement;
      return at.get(0) as Y.XmlText;
    };
    // B takes the list's first item and the secret's first line, made before A's letters in them reach the room.
    const bBody = change(b.body, (f) => (f.get(0) as Y.XmlElement).delete(0, 1));
    const bSecret = change(sb.ydoc, (f) => f.delete(0, 1));
    a.s.send(editOf(w, a, change(a.body, (f) => firstText(f.get(0) as Y.XmlElement).insert(3, "X"))));
    await until("A's body edit", () => of(a.s, "accepted").length === 1);
    a.s.send({ ...editOf(w, a, ""), parts: [{ doc: secretId, history: sa.history, update: change(sa.ydoc, (f) => firstText(f.get(0) as Y.XmlElement).insert(3, "Y")) }] });
    await until("A's secret edit", () => of(a.s, "accepted").length === 2);
    b.s.send({ ...editOf(w, b, bBody), parts: [{ doc: "body", history: b.history, update: bBody }, { doc: secretId, history: sb.history, update: bSecret }] });
    await until("B's answer", () => of(b.s, "accepted").length === 1 || of(b.s, "refused").length === 1 || b.s.ws.readyState !== 1);
    assert.equal(of(b.s, "refused").length, 0, JSON.stringify(of(b.s, "refused")));
    const relayOf = (x: TestSocket) => of(x, "update").at(-1)! as { unseen?: Record<string, string> };
    await until("the relays", () => relayOf(a.s)?.unseen !== undefined && of(reader.s, "update").length === 2);
    assert.deepEqual(Object.keys(relayOf(a.s).unseen!).sort(), ["body", secretId].sort(), "a DM reads both");
    assert.deepEqual(Object.keys(relayOf(reader.s).unseen ?? {}), ["body"], "a Player the body's alone");
  });
});

describe("no edit overtakes one told to wait", () => {
  test("an edit past its account's allowance answers busy with a new mode number, the edits behind it busy too under the old one, and all of them go in order under the new one", async () => {
    const w = await world();
    const a = await tabOn(w, w.dm, 121);
    allowance.short(w.dm.account);
    const sent = [editOf(w, a, typed(a, letters(0, "One "))), editOf(w, a, typed(a, letters(0, "Two "))), editOf(w, a, typed(a, letters(0, "Three ")))];
    for (const e of sent) a.s.send(e);
    await until("three answers", () => of(a.s, "refused").length === 3);
    const refusals = of(a.s, "refused") as Array<{ n: number; why: string; m: number; retry: number }>;
    assert.deepEqual(refusals.map((r) => [r.n, r.why]), [[1, "busy"], [2, "busy"], [3, "busy"]]);
    assert.ok(refusals.every((r) => r.m === refusals[0]!.m && r.m > a.m), "one mode number past the old one for all three");
    assert.doesNotMatch(roomText(w), /One|Two|Three/, "nothing applied");
    // The allowance back, the tab sends what waits, oldest first, under the new number, with their own numbers.
    allowance.back(w.dm.account);
    a.m = refusals[0]!.m;
    for (const e of sent) a.s.send({ ...e, m: a.m });
    await until("three accepted", () => of(a.s, "accepted").length === 3);
    assert.deepEqual(of(a.s, "accepted").map((m) => m.n), [1, 2, 3]);
    assert.match(roomText(w), /Three Two One Harbor lights/);
  });

  test("an edit under a mode number from before a mode change answers read_only, one from between a busy and it busy, and none under a number never given passes", async () => {
    const w = await world();
    const a = await tabOn(w, w.dm, 131);
    allowance.short(w.dm.account);
    a.s.send(editOf(w, a, typed(a, letters(0, "Wait "))));
    await until("busy", () => of(a.s, "refused").length === 1);
    const busy = of(a.s, "refused")[0]! as { m: number };
    allowance.back(w.dm.account);
    // Told to wait again: a resend under the new number while the allowance is short once more.
    allowance.short(w.dm.account);
    a.s.send({ ...editOf(w, a, typed(a, letters(0, "Again "))), m: busy.m });
    await until("busy again", () => of(a.s, "refused").length === 2);
    const again = of(a.s, "refused")[1]! as { m: number; why: string };
    assert.equal(again.why, "busy");
    assert.ok(again.m > busy.m, "a resend told to wait raises the number once more");
    allowance.back(w.dm.account);
    a.s.send({ ...editOf(w, a, typed(a, letters(0, "Late "))), m: busy.m });
    await until("a third answer", () => of(a.s, "refused").length === 3);
    assert.deepEqual([(of(a.s, "refused")[2]! as { why: string; m: number }).why, (of(a.s, "refused")[2]! as { m: number }).m], ["busy", again.m], "under the number between, busy with the latest");
    a.s.send({ ...editOf(w, a, typed(a, letters(0, "Never "))), m: again.m + 5 });
    assert.equal((await a.s.closed).code, CLOSE.violation);
  });
});

describe("no edit overtakes one told to wait, in each order", () => {
  test("edits queued behind one told to wait at its turn answer busy at theirs, under the number it raised, and go in order once sent again", async () => {
    const w = await world();
    const a = await tabOn(w, w.dm, 161);
    // The campaign's executor held, so the three edits wait in their account's queue.
    let release = () => {};
    liveOf(app).executors.queue(w.campaign, SYSTEM, 0, (done) => (release = done));
    const sent = [editOf(w, a, typed(a, letters(0, "One "))), editOf(w, a, typed(a, letters(0, "Two "))), editOf(w, a, typed(a, letters(0, "Three ")))];
    for (const e of sent) a.s.send(e);
    await until("three queued", () => liveOf(app).executors.of(w.campaign).waiting(w.dm.account).tasks === 3);
    // The allowance runs short before the first one's turn, as another campaign's edit would spend it.
    allowance.short(w.dm.account);
    release();
    await until("three answers", () => of(a.s, "refused").length === 3);
    const refusals = of(a.s, "refused") as Array<{ n: number; why: string; m: number }>;
    assert.deepEqual(refusals.map((r) => [r.n, r.why, r.m]), [1, 2, 3].map((n) => [n, "busy", refusals[0]!.m]));
    assert.doesNotMatch(roomText(w), /One|Two|Three/);
    allowance.back(w.dm.account);
    a.m = refusals[0]!.m;
    for (const e of sent) a.s.send({ ...e, m: a.m });
    await until("three accepted", () => of(a.s, "accepted").length === 3);
    assert.match(roomText(w), /Three Two One Harbor lights/);
  });

  test("an edit that crossed a change of mode after a busy answers read_only and drops the rest, and one sent knowing its viewer may not write closes 4003", async () => {
    const w = await world();
    const b = await tabOn(w, w.dm2, 171);
    allowance.short(w.dm2.account);
    b.s.send(editOf(w, b, typed(b, letters(0, "Wait "))));
    await until("busy", () => of(b.s, "refused").length === 1);
    const busy = of(b.s, "refused")[0]! as { m: number };
    allowance.back(w.dm2.account);
    // The second DM becomes a Player, which reads the page: its subscription turns to read mode under a newer number.
    await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [w.campaign, w.dm2.account]);
    await Promise.race([liveOf(app).rechecks.checkNow(w.campaign), new Promise((_, reject) => setTimeout(() => reject(new Error("the check took too long")), 5_000))]);
    await until("the mode", () => of(b.s, "mode").length === 1);
    const mode = of(b.s, "mode")[0]! as { m: number; mode: string };
    assert.equal(mode.mode, "read");
    assert.ok(mode.m > busy.m);
    b.s.send({ ...editOf(w, b, typed(b, letters(0, "Crossed "))), m: busy.m });
    await until("read_only", () => of(b.s, "refused").length === 2);
    assert.equal((of(b.s, "refused")[1]! as { why: string }).why, "read_only");
    b.s.send({ ...editOf(w, b, typed(b, letters(0, "Dropped "))), m: busy.m });
    await settled(b.s);
    assert.equal(of(b.s, "refused").length, 2, "the later edit dropped, unanswered");
    b.s.send({ ...editOf(w, b, typed(b, letters(0, "Knowing "))), m: mode.m });
    assert.equal((await b.s.closed).code, CLOSE.violation, "an edit under the new number knew its viewer may not write");
    assert.doesNotMatch(roomText(w), /Wait|Crossed|Dropped|Knowing/);
  });
});

describe("a change of mode crossed", () => {
  test("an edit that crossed two changes of mode answers read_only, though its subscription writes again, and not busy", async () => {
    const w = await world();
    const b = await tabOn(w, w.dm2, 191);
    const before = b.m;
    const check = () => Promise.race([liveOf(app).rechecks.checkNow(w.campaign), new Promise((_, reject) => setTimeout(() => reject(new Error("the check took too long")), 5_000))]);
    await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [w.campaign, w.dm2.account]);
    await check();
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [w.campaign, w.dm2.account]);
    await check();
    await until("two modes", () => of(b.s, "mode").length === 2);
    assert.deepEqual(of(b.s, "mode").map((m) => m.mode), ["read", "edit"]);
    b.s.send({ ...editOf(w, b, typed(b, letters(0, "Old "))), m: before });
    await until("the answer", () => of(b.s, "refused").length === 1);
    assert.equal((of(b.s, "refused")[0]! as { why: string }).why, "read_only");
    assert.doesNotMatch(roomText(w), /Old/);
  });
});

describe("what the room does not take yet", () => {
  test("an edit the room stores first, a change of the body's blocks, closes its socket 4003 as every edit did, and logs nothing new", async () => {
    const w = await world();
    const a = await tabOn(w, w.dm, 141);
    const before = log.entries().length;
    const enter = typed(a, (f) => f.insert(1, [new Y.XmlElement("paragraph")]));
    a.s.send(editOf(w, a, enter));
    assert.equal((await a.s.closed).code, CLOSE.violation);
    assert.ok(!log.entries().slice(before).some((e) => e.msg !== "socket closed" && e.msg !== "socket opened" && (e.level as number) >= 40), "no warning or error for it");
    assert.doesNotMatch(roomText(w), /<paragraph><\/paragraph>/);
  });

  test("an edit that adds a handle closes its socket 4003 as every edit did", async () => {
    const w = await world();
    const target = await insertPage(owner, { campaign: w.campaign, audience: "party", title: "Harbor" });
    const a = await tabOn(w, w.dm, 151);
    const handle = "00000000-0000-4000-8000-0000000000c1";
    const mention = typed(a, (f) => {
      const text = (f.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      const m = new Y.XmlElement("pageMention");
      m.setAttribute("link", handle);
      m.setAttribute("text", "Harbor");
      (f.get(0) as Y.XmlElement).insert(1, [m]);
      void text;
    });
    a.s.send(editOf(w, a, mention, { links: { [handle]: target } }));
    assert.equal((await a.s.closed).code, CLOSE.violation);
  });
});
