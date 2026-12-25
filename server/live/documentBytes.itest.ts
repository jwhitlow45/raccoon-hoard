import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, openSocket, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { bytesHold, bytesOf, clientsOf, comparableStream, docsOf } from "../fixtures/liveStates.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { DRAWN_CLIENT_MIN } from "./rooms.ts";
import { liveOf } from "./socket.ts";

/**
 * What a Player, a Viewer and a DM's preview of that Player receive in the
 * bytes of every state of a page (docs/design/m5-coediting.md, sections 1,
 * 5.3 and 5.15, Appendix J): a party page that mentions a person whose
 * name a DM then hides behind an alias, with a secret only another Player
 * reads, one only the DMs read, one the party reads, and one the party
 * reads that a DM's save then cuts. A DM's socket holds the page open
 * throughout, so its room is loaded before each write and loads again
 * after it. Each planted word and each hidden ID is searched in the raw
 * bytes of every state, state vector and anchor, where Yjs would keep
 * deleted text and old names, and never in a decoded document. Every
 * client number they carry must be one a build drew, and the three
 * readers' first documents compare alike by their structs, so a number
 * that carried what a reader may not read would show (ROOMS-FABLE-6).
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, live: { rooms: { leftMs: 300 } } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

/** A planted word, unlike any other text of the test. */
const canary = (word: string) => `${word}${randomUUID().slice(0, 8)}`;

type World = { campaign: string; dm: TestSession; bree: TestSession; corin: TestSession; vale: TestSession };

async function connect(w: World, who: TestSession): Promise<TestSocket> {
  const s = await openSocket({ port, campaign: w.campaign, cookie: who.cookie, headers: { "cf-connecting-ip": freshIp() } });
  await s.hello(who);
  return s;
}

async function call(w: World, who: TestSession, method: "POST" | "GET", path: string, body?: unknown) {
  const res = await app.inject({
    method,
    url: `/api/campaigns/${w.campaign}${path}`,
    remoteAddress: freshIp(),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "sec-fetch-site": "same-origin", cookie: who.cookie, [PAGE_SESSION_HEADER]: who.id },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  assert.ok(res.statusCode < 300, `${method} ${path}: ${res.statusCode} ${res.body}`);
  return res.json<Record<string, unknown>>();
}

async function settled(s: TestSocket): Promise<void> {
  const pongs = s.messages.filter((m) => m.t === "pong").length;
  s.send({ t: "ping" });
  await until("the pong", () => s.messages.filter((m) => m.t === "pong").length > pongs);
}

async function answer(s: TestSocket, o: number): Promise<Record<string, unknown>> {
  await until(`the answer to open ${o}`, () => s.messages.some((m) => (m.t === "opened" || m.t === "closed") && m.o === o));
  return s.messages.find((m) => (m.t === "opened" || m.t === "closed") && m.o === o)!;
}

const text = (t: string) => ({ type: "text", text: t });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const secret = (id: string, ...blocks: unknown[]) => ({ type: "secret", attrs: { id }, content: blocks });
const doc = (...content: unknown[]) => ({ type: "doc", content });

/** Whether any message carries `needle` in the bytes of a document it sends, or anywhere in its JSON when `json`. */
function carries(messages: ReadonlyArray<Record<string, unknown>>, needle: string, json: boolean): string | null {
  for (const m of messages) {
    if (bytesHold(m, needle)) return `the bytes of a ${String(m.t)}`;
    if (json && JSON.stringify(m).includes(needle)) return `a ${String(m.t)}`;
  }
  return null;
}

describe("the bytes of every state a reader receives", () => {
  test("never hold a secret it cannot read, a name hidden from it once hidden, or a secret's text once cut, from the room, from what is stored and in each reset", async () => {
    const dm = await signedIn(owner);
    const bree = await signedIn(owner);
    const corin = await signedIn(owner);
    const vale = await signedIn(owner);
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [bree.account, "player"],
      [corin.account, "player"],
      [vale.account, "viewer"],
    ]);
    const w: World = { campaign, dm, bree, corin, vale };
    const words = { real: canary("Zarvox"), corin: canary("Wyvernfang"), dms: canary("Krakenmoot"), party: canary("Ferrylight"), cut: canary("Basiliskwort"), open: canary("Dawnwatch") };
    const made = async (title: string, type: string) => ((await call(w, dm, "POST", "/pages", { type, title })).page as { id: string }).id;
    const person = await made(words.real, "person");
    const docks = await made("The Docks", "place");
    const [handle, toCorin, toDms, toParty, toCut] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const opening = (...secrets: unknown[]) => doc(paragraph(text(`Ask `), mention(handle, words.real), text(` at ${words.open}.`)), ...secrets);
    const all = [
      secret(toCorin, paragraph(text(`${words.corin} for Corin`))),
      secret(toDms, paragraph(text(`${words.dms} for the DMs`))),
      secret(toParty, paragraph(text(`${words.party} for the party`))),
      secret(toCut, paragraph(text(`${words.cut} until cut`))),
    ];
    const first = await call(w, dm, "POST", `/pages/${docks}/body`, { baseRev: 0, saveId: randomUUID(), doc: opening(...all), newLinks: { [handle]: person } });
    for (const page of [person, docks]) await call(w, dm, "POST", `/pages/${page}/audience`, { audience: "party" });
    await call(w, dm, "POST", `/pages/${docks}/audience`, { audience: "chosen", readers: [corin.account], item: { kind: "secret", id: toCorin } });
    for (const id of [toParty, toCut]) await call(w, dm, "POST", `/pages/${docks}/audience`, { audience: "party", item: { kind: "secret", id } });

    // The DM's room holds every document, built from the JSON, before any reader opens.
    const writer = await connect(w, dm);
    const built = await answer(writer, writer.open(docks));
    assert.equal(built.mode, "edit");
    const sockets = { bree: await connect(w, bree), vale: await connect(w, vale), preview: await connect(w, dm), corin: await connect(w, corin) };
    const firsts = new Map<string, Record<string, unknown>>();
    for (const [name, s] of Object.entries(sockets)) firsts.set(name, await answer(s, s.open(docks, name === "preview" ? bree.account : undefined)));
    const readers = { bree: sockets.bree, vale: sockets.vale, preview: sockets.preview };

    // The controls: the scan reads what a reader receives, the party's secret and the body's own words.
    for (const [name, s] of Object.entries(readers)) {
      assert.ok(carries(s.messages, words.party, false), `${name} reads the party's secret in its bytes`);
      assert.ok(carries(s.messages, words.open, false), `${name} reads the body in its bytes`);
      assert.ok(carries(s.messages, words.cut, false), `${name} reads the secret not yet cut`);
    }
    assert.ok(carries(sockets.corin.messages, words.corin, false), "Corin reads the secret chosen for her");

    // The cut: the DM's save leaves the secret out and deletes it, and the room loads again from what the save stored.
    // The public body never held the secret, so its JSON stays equal and keeps its state and history (D-261225-6).
    const cutFrom = new Map(Object.entries(readers).map(([name, s]) => [name, s.messages.length]));
    await call(w, dm, "POST", `/pages/${docks}/body`, { baseRev: first.bodyRev, saveId: randomUUID(), doc: opening(all[0], all[1], all[2]), deleted: [toCut] });
    for (const s of [...Object.values(sockets), writer]) await settled(s);
    for (const [name, s] of Object.entries(readers)) {
      const after = s.messages.slice(cutFrom.get(name));
      assert.ok(!after.some((m) => m.t === "reset" && m.doc === "body"), `${name} takes no reset of the body, whose JSON the cut left equal`);
      assert.ok(
        after.some((m) => m.t === "update" && ((m.secrets as { remove?: string[] }).remove ?? []).includes(toCut)),
        `${name} loses the cut secret`,
      );
      assert.equal(carries(after, words.cut, false), null, `${name}: nothing after the cut carries its text`);
      for (const m of after) for (const { doc: d } of docsOf(m)) assert.notEqual(d, toCut, `${name}: no document of the cut secret`);
    }

    // The hide: the person's name becomes a true value only the DMs read, and every label that held it is rewritten.
    const hideFrom = new Map(Object.entries(readers).map(([name, s]) => [name, s.messages.length]));
    await call(w, dm, "POST", `/pages/${person}/properties`, { alias: "The Harbormaster" });
    for (const s of [...Object.values(sockets), writer]) await settled(s);
    for (const [name, s] of Object.entries(readers)) {
      const after = s.messages.slice(hideFrom.get(name));
      assert.ok(
        after.some((m) => m.t === "reset" && m.doc === "body"),
        `${name} took the body built after the hide`,
      );
      assert.equal(carries(after, words.real, true), null, `${name}: nothing after the hide carries the hidden name`);
    }

    // Opened again, from the room, then from what is stored once it unloads, and with the first open's histories.
    const reopened = new Map<string, Array<Record<string, unknown>>>();
    for (const [name, s] of Object.entries(readers)) {
      s.send({ t: "close", page: docks });
      const from = s.messages.length;
      const first = firsts.get(name)!;
      const have = Object.fromEntries(docsOf(first).flatMap(({ doc: d, d: x }) => (x.history === null ? [] : [[d, { history: x.history, sv: x.sv }]])));
      await answer(s, s.open(docks, name === "preview" ? bree.account : undefined));
      s.send({ t: "close", page: docks });
      await answer(s, s.open(docks, name === "preview" ? bree.account : undefined, have));
      reopened.set(name, s.messages.slice(from));
    }
    writer.send({ t: "close", page: docks });
    sockets.corin.send({ t: "close", page: docks });
    await until("the room unloaded", () => liveOf(app).rooms.size === 0);
    for (const [name, s] of Object.entries(readers)) {
      s.send({ t: "close", page: docks });
      const from = s.messages.length;
      await answer(s, s.open(docks, name === "preview" ? bree.account : undefined));
      reopened.get(name)!.push(...s.messages.slice(from));
    }
    for (const [name, messages] of reopened) {
      const opens = messages.filter((m) => m.t === "opened");
      assert.equal(opens.length, 3, `${name} opened from the room twice and from what is stored once`);
      assert.ok(carries(opens, words.party, false), `${name} still reads the party's secret`);
      for (const needle of [words.cut, words.real, toCut]) assert.equal(carries(messages, needle, true), null, `${name}: an open after the writes carries ${needle}`);
    }

    // Throughout: every client a reader met is one a build drew, and the readers' first documents are alike, struct by struct.
    for (const [name, s] of Object.entries(readers)) for (const m of s.messages) for (const n of clientsOf(m)) assert.ok(n >= DRAWN_CLIENT_MIN, `${name}: a ${String(m.t)} holds client ${n}, which no build drew`);
    const docsAlike = (name: string) => {
      const [first] = comparableStream([firsts.get(name)!]) as Array<{ body: unknown; secrets: unknown }>;
      return { body: first!.body, secrets: first!.secrets };
    };
    for (const name of ["vale", "preview"]) assert.deepStrictEqual(docsAlike(name), docsAlike("bree"), `${name} took the documents bree took`);

    // Throughout: no secret another reads, its text or its ID, in any byte or field any reader received.
    for (const [name, s] of Object.entries(readers)) {
      for (const needle of [words.corin, words.dms, toCorin, toDms]) assert.equal(carries(s.messages, needle, true), null, `${name} received ${needle}`);
      assert.ok(s.messages.some((m) => bytesOf(m).length > 0));
    }
    for (const s of [...Object.values(sockets), writer]) s.ws.terminate();
    await until("every socket closed", () => liveOf(app).sockets.size === 0);
  });
});
