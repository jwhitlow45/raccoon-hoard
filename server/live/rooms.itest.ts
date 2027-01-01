import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import * as Y from "yjs";
import WebSocket from "ws";
import { SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { BUSY_RETRY_S, MAX_FRAME_BYTES } from "#shared/live/limits.ts";
import { openMessage } from "#shared/live/messages.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, openSocket, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { clientsOf, contentOf, decoded, recordedDraw } from "../fixtures/liveStates.ts";
import { freshIp, insertPage, insertSecret, insertTrueValue, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { LogCapture } from "../testing.ts";
import { asOneRequest, workDoneInRequest } from "../auth/tx.ts";
import { SYSTEM } from "./executor.ts";
import { liveOf } from "./socket.ts";
import { drawClient, loadRoom, type RoomDoc, type RoomLog, type StoreFirst } from "./rooms.ts";
import { boundedApply, ConflictsPastBound } from "./conflicts.ts";
import { heldStructs } from "./scratch.ts";

/**
 * Rooms that load and serve (docs/design/m5-coediting.md, sections 1, 5.3
 * and 6, Appendix J): a writer's open builds or takes each document and
 * stores what it built at once, every viewer takes the documents it reads
 * with their histories and states, from the room or from what is stored,
 * a load that gives a document a new history sends `reset` to each socket
 * holding it, and a save to a page a room or a socket holds holds the page
 * and loads the room again from what it stored.
 */

/** Short, so a room unloads within the test after its last subscription in edit mode closes. */
const LEFT_MS = 300;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();
const { draw, drawn } = recordedDraw();
const opened: TestSocket[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  // A campaign's first timed check falls at random within its period of the campaign's first socket. An hour keeps it out
  // of every test, where a recheck between a write outside the room and the room's store would load the room before
  // the store's guard meets that write.
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, live: { rooms: { leftMs: LEFT_MS, draw }, checkMs: 3_600_000 } });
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

type World = { campaign: string; dm: TestSession; player: TestSession; viewer: TestSession };

async function world(): Promise<World> {
  const dm = await signedIn(owner);
  const player = await signedIn(owner);
  const viewer = await signedIn(owner);
  const campaign = await seedCampaign(owner, [
    [dm.account, "dm"],
    [player.account, "player"],
    [viewer.account, "viewer"],
  ]);
  return { campaign, dm, player, viewer };
}

async function connect(w: World, who: TestSession): Promise<TestSocket> {
  const s = await openSocket({ port, campaign: w.campaign, cookie: who.cookie, headers: { "cf-connecting-ip": freshIp() } });
  opened.push(s);
  await s.hello(who);
  return s;
}

function call(w: World, who: TestSession, method: "GET" | "POST", path: string, body?: unknown) {
  return app.inject({
    method,
    url: `/api/campaigns/${w.campaign}${path}`,
    remoteAddress: freshIp(),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "sec-fetch-site": "same-origin", cookie: who.cookie, [PAGE_SESSION_HEADER]: who.id },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

/** A ping answered, so the socket holds every message the server sent before it. */
async function settled(s: TestSocket): Promise<void> {
  const pongs = s.messages.filter((m) => m.t === "pong").length;
  s.send({ t: "ping" });
  await until("the pong", () => s.messages.filter((m) => m.t === "pong").length > pongs);
}

/** The answer to the socket's open numbered `o`. */
async function answer(s: TestSocket, o: number): Promise<Record<string, unknown>> {
  await until(`the answer to open ${o}`, () => s.messages.some((m) => (m.t === "opened" || m.t === "closed") && m.o === o));
  return s.messages.find((m) => (m.t === "opened" || m.t === "closed") && m.o === o)!;
}

const text = (t: string) => ({ type: "text", text: t });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const secret = (id: string, ...blocks: unknown[]) => ({ type: "secret", attrs: { id }, content: blocks });
const doc = (...content: unknown[]) => ({ type: "doc", content });

type Doc = { history: string | null; sv: string; storedSv?: string; state: string | null; diff?: true };
type SecretDoc = Doc & { id: string; anchor?: string };

/** A page's stored body: its state, history, counts and counted bytes. */
/** lib0's varuint, for an update written by hand. */
function lebOf(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push(0x80 | n % 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
}

async function storedPage(page: string) {
  const { rows } = await owner.query<{ body_ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null; text_bytes: number; counted: number; body_rev: number }>(
    "select body_ydoc, ydoc_id::text as ydoc_id, ydoc_structs, ydoc_build_structs, text_bytes, hoard_page_bytes(id) as counted, body_rev from pages where id = $1",
    [page],
  );
  return rows[0]!;
}

/** Each stored secret of a page, by ID. */
async function storedSecrets(page: string) {
  const { rows } = await owner.query<{ id: string; ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null; anchor: Buffer; at: number; place: number }>(
    "select id::text as id, ydoc, ydoc_id::text as ydoc_id, ydoc_structs, ydoc_build_structs, anchor, at, place from page_secrets where page_id = $1",
    [page],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/** The index in a body's state that an anchor resolves to. */
function anchorIndex(bodyState: string | Buffer, anchor: string | Buffer): number | null {
  const body = typeof bodyState === "string" ? decoded(bodyState) : decodedBytes(bodyState);
  const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(typeof anchor === "string" ? Buffer.from(anchor, "base64") : anchor), body);
  body.destroy();
  return at === null ? null : at.index;
}

function decodedBytes(state: Buffer): Y.Doc {
  const d = new Y.Doc();
  Y.applyUpdate(d, state);
  return d;
}

/** The clients a state's vector names. */
const clients = (sv: string) => [...Y.decodeStateVector(Buffer.from(sv, "base64")).keys()];

const NO_STATE = { history: null, state: null };

describe("a writer's open", () => {
  test("builds each document from its JSON under a new history and a client drawn for it, stores it at once with its counts, each anchor at its `at`, and the page's bytes", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Low tide"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 0, body: doc(paragraph(text("Only the DMs"))) });
    const shared = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const twin = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Low tide"))) });
    const dm = await connect(w, w.dm);
    const got = await answer(dm, dm.open(page));
    assert.equal(got.mode, "edit");
    const body = got.body as Doc;
    assert.match(body.history ?? "", /^[0-9a-f-]{36}$/);
    assert.ok(body.state !== null && contentOf(body.state).includes("Harbor lights"));
    assert.equal(body.storedSv, body.sv, "what is stored is what the room holds");
    assert.notDeepEqual(clients(body.sv), [1], "a client drawn for the build, never the anchors' fixed one");
    const secrets = got.secrets as SecretDoc[];
    assert.deepEqual(
      secrets.map((x) => x.id),
      [hidden, shared],
    );
    for (const x of secrets) assert.ok(x.history !== null && x.state !== null && x.storedSv === x.sv);
    assert.ok(contentOf(secrets[1]!.state!).includes("The ferry runs late"));
    const row = await storedPage(page);
    assert.equal(row.ydoc_id, body.history);
    assert.equal(row.ydoc_structs, structCount(row.body_ydoc!));
    assert.equal(row.ydoc_build_structs, row.ydoc_structs, "the build count is the build's own");
    assert.equal(row.text_bytes, row.counted, "the page's bytes count the states it stored");
    assert.equal(contentOf(row.body_ydoc!.toString("base64")), contentOf(body.state!));
    const rows = await storedSecrets(page);
    for (const x of secrets) {
      const r = rows.get(x.id)!;
      assert.equal(r.ydoc_id, x.history);
      assert.equal(r.ydoc_structs, structCount(r.ydoc!));
      assert.equal(r.ydoc_build_structs, r.ydoc_structs);
      assert.equal(r.anchor.toString("base64"), x.anchor, "the anchor sent is the one stored");
      assert.equal(anchorIndex(row.body_ydoc!, r.anchor), r.at, "each anchor built again from its `at`");
    }
    // The same JSON built for another page draws another client and history.
    const other = (await answer(dm, dm.open(twin))).body as Doc;
    assert.notEqual(other.history, body.history);
    assert.notDeepEqual(clients(other.sv), clients(body.sv));
  });

  test("sends reset for each document it built to each socket holding it, the secrets only to their readers, with the anchors the build moved", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 0, body: doc(paragraph(text("Only the DMs"))) });
    const shared = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.deepEqual({ history: (read.body as Doc).history, state: (read.body as Doc).state }, NO_STATE, "no state yet: the reader keeps the JSON it read");
    assert.deepEqual(
      (read.secrets as SecretDoc[]).map((x) => [x.id, x.anchor, x.history, x.state]),
      [[shared, undefined, null, null]],
      "and no anchor, which says nothing without the body's state (STORED-DOCS-OPUS-11)",
    );
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    await settled(player);
    const resets = player.messages.filter((m) => m.t === "reset");
    assert.deepEqual(
      resets.map((m) => [m.doc, m.rebase]),
      [
        ["body", false],
        [shared, false],
      ],
      "never the secret the Player cannot read",
    );
    assert.equal(resets[0]!.history, (built.body as Doc).history);
    assert.equal(contentOf(resets[0]!.state as string), contentOf((built.body as Doc).state!));
    const moved = player.messages.filter((m) => m.t === "update");
    assert.equal(moved.length, 1);
    assert.deepEqual(moved[0]!.secrets, { order: [shared], anchors: { [shared]: (built.secrets as SecretDoc[])[1]!.anchor } });
    assert.ok(!JSON.stringify(player.messages).includes(hidden), "nothing names the hidden secret");
    // A Viewer opening now takes the room's documents, without the stored state vector only a writer receives.
    const viewer = await connect(w, w.viewer);
    const seen = await answer(viewer, viewer.open(page));
    assert.equal((seen.body as Doc).history, (built.body as Doc).history);
    assert.equal((seen.body as Doc).storedSv, undefined);
    assert.deepEqual(
      (seen.secrets as SecretDoc[]).map((x) => [x.id, x.history, x.storedSv]),
      [[shared, (built.secrets as SecretDoc[])[1]!.history, undefined]],
    );
  });

  test("builds a state with no history again from its JSON under a drawn client, builds a state the counting marked unreadable again in the same store, and overwrites nothing for JSON that cannot be built", async () => {
    const w = await world();
    const dm = await connect(w, w.dm);
    // A state as 4c's save and Duplicate stored it: no history, built as the fixed client 1, its count read at start.
    const kept = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Built from the JSON"))) });
    const made = buildDocument(doc(paragraph(text("Built from the JSON"))) as BodyJson, 1);
    const state = Buffer.from(Y.encodeStateAsUpdate(made));
    made.destroy();
    await owner.query("update pages set body_ydoc = $2, ydoc_structs = $3 where id = $1", [kept, state, structCount(state)]);
    const taken = (await answer(dm, dm.open(kept))).body as Doc;
    const row = await storedPage(kept);
    assert.ok(!row.body_ydoc!.equals(state), "the build's store replaced the bytes");
    assert.equal(row.ydoc_id, taken.history);
    assert.equal(row.ydoc_build_structs, structCount(row.body_ydoc!), "its build count is the build's own count");
    assert.equal(clients(taken.sv).length, 1);
    assert.ok(drawn.has(clients(taken.sv)[0]!), "a client the rooms drew, never 1 (ROOMS-FABLE-11, ROOMS-FABLE-14)");
    assert.ok(contentOf(taken.state!).includes("Built from the JSON"));

    const GARBAGE = Buffer.from([0x00, 0x09, 0x01]);
    const unreadable = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Built again"))) });
    await owner.query("update pages set body_ydoc = $2, ydoc_structs = -1 where id = $1", [unreadable, GARBAGE]);
    const rebuilt = (await answer(dm, dm.open(unreadable))).body as Doc;
    const fixed = await storedPage(unreadable);
    assert.ok(!fixed.body_ydoc!.equals(GARBAGE), "the build's store replaced the bytes");
    assert.ok(fixed.ydoc_structs! >= 0);
    assert.equal(fixed.ydoc_id, rebuilt.history);
    assert.ok(contentOf(rebuilt.state!).includes("Built again"));

    const broken = await insertPage(owner, { campaign: w.campaign, title: "Broken", body: { type: "doc", content: [{ type: "nonsense" }] } });
    await owner.query("update pages set body_ydoc = $2, ydoc_structs = -1 where id = $1", [broken, GARBAGE]);
    const before = await storedPage(broken);
    const from = log.lines.length;
    const o = dm.open(broken);
    assert.deepEqual(await answer(dm, o), { t: "closed", page: broken, o, why: "busy", retry: BUSY_RETRY_S });
    const after = await storedPage(broken);
    assert.ok(after.body_ydoc!.equals(GARBAGE), "nothing overwritten");
    assert.deepEqual([after.ydoc_id, after.ydoc_structs, after.ydoc_build_structs, after.text_bytes], [before.ydoc_id, -1, before.ydoc_build_structs, before.text_bytes]);
    const lines = log.entries().filter((l) => l.msg === "document unbuildable");
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0]!.pageId, lines[0]!.code, lines[0]!.secretId], [broken, "unbuildable", undefined]);
    assert.ok(!log.lines.slice(from).join("").includes("nonsense"), "the line holds no content");
    assert.equal((await call(w, w.dm, "GET", `/pages/${broken}`)).statusCode, 200, "the page stays readable over HTTP");
    const retried = dm.open(broken);
    assert.equal((await answer(dm, retried)).why, "busy");
    assert.equal(log.entries().filter((l) => l.msg === "document unbuildable" && l.pageId === broken).length, 1, "a tab's retry writes no second line");

    const withSecret = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Fine"))) });
    const bad = await insertSecret(owner, { campaign: w.campaign, page: withSecret, body: { type: "doc", content: [{ type: "nonsense" }] } });
    const o2 = dm.open(withSecret);
    assert.equal((await answer(dm, o2)).why, "busy");
    assert.equal((await storedPage(withSecret)).ydoc_id, null, "the body built in the same load was not stored either");
    const line = log.entries().filter((l) => l.msg === "document unbuildable").at(-1)!;
    assert.deepEqual([line.pageId, line.secretId, line.code], [withSecret, bad, "unbuildable"]);
  });

  test("sends a reader holding the body's state, when a writer's load builds the body again, only the anchors whose bytes the build changed: one at the body's start has the same bytes in every build (ROOMS-OPUS-7)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Tide pools"))) });
    const atStart = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 0, body: doc(paragraph(text("First"))) });
    const later = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Second"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.ok((read.body as Doc).state !== null, "the reader holds the body's state, from the room");
    const held = new Map((read.secrets as SecretDoc[]).map((x) => [x.id, x.anchor]));
    dm.send({ t: "close", page });
    await until("the room unloaded", () => liveOf(app).rooms.get(w.campaign, page) === null);
    // The body's state goes, as a store that kept none would leave it, so the next load builds it again with another client.
    await owner.query("update pages set body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null where id = $1", [page]);
    const before = player.messages.length;
    const rebuilt = await answer(dm, dm.open(page));
    assert.notDeepEqual(clients((rebuilt.body as Doc).sv), clients((built.body as Doc).sv));
    await settled(player);
    const anchorsNow = new Map((rebuilt.secrets as SecretDoc[]).map((x) => [x.id, x.anchor]));
    assert.equal(anchorsNow.get(atStart), held.get(atStart), "the anchor at the start kept its bytes");
    assert.notEqual(anchorsNow.get(later), held.get(later), "the later one did not");
    const after = player.messages.slice(before).filter((m) => m.page === page);
    assert.deepEqual(after.map((m) => [m.t, m.doc]), [["reset", "body"], ["update", undefined]]);
    assert.deepEqual(after[1]!.secrets, { order: [atStart, later], anchors: { [later]: anchorsNow.get(later) } });
  });

  test("sends a reader that held the page without the body's state the built state and its anchors when a writer's load builds a body whose stored state has no history (ROOMS-FABLE-11)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Kept as stored"))) });
    const shared = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const made = buildDocument(doc(paragraph(text("Kept as stored"))) as BodyJson, 7);
    const state = Buffer.from(Y.encodeStateAsUpdate(made));
    const anchor = Buffer.from(anchorsIn(made, [{ id: shared, at: 1 }]).get(shared)!);
    made.destroy();
    await owner.query("update pages set body_ydoc = $2, ydoc_structs = $3 where id = $1", [page, state, structCount(state)]);
    await owner.query("update page_secrets set anchor = $2 where id = $1", [shared, anchor]);
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.equal((read.body as Doc).state, null, "a state with no history goes to no reader");
    assert.deepEqual((read.secrets as SecretDoc[]).map((x) => [x.id, x.anchor]), [[shared, undefined]], "nor its anchor");
    const dm = await connect(w, w.dm);
    const taken = await answer(dm, dm.open(page));
    await settled(player);
    const reset = player.messages.find((m) => m.t === "reset" && m.doc === "body");
    assert.equal(reset?.history, (taken.body as Doc).history, "the body's new history");
    assert.ok(!Buffer.from(reset!.state as string, "base64").equals(state), "and the state built from its JSON, not the one stored");
    assert.ok(clientsOf(reset!).every((n) => drawn.has(n)), "under a client the rooms drew");
    const built = (await owner.query<{ anchor: Buffer }>("select anchor from page_secrets where id = $1", [shared])).rows[0]!.anchor;
    assert.ok(!built.equals(anchor), "the anchor built again with it");
    assert.equal(anchorIndex(Buffer.from(reset!.state as string, "base64"), built), 1);
    const updates = player.messages.filter((m) => m.t === "update");
    assert.deepEqual(updates.map((m) => m.secrets), [{ order: [shared], anchors: { [shared]: built.toString("base64") } }], "the built anchor once");
    assert.deepEqual((taken.secrets as SecretDoc[]).map((x) => [x.id, x.anchor]), [[shared, built.toString("base64")]]);
  });

  test("builds again from its JSON a stored state that decodes and holds other text, a single changed byte's included, under a new history, with each anchor at its `at` and a line naming the document alone", async () => {
    const w = await world();
    const dm = await connect(w, w.dm);
    const json = doc(paragraph(text("Harbor lights")), paragraph(text("Second")));
    const page = await insertPage(owner, { campaign: w.campaign, body: json });
    const id = await insertSecret(owner, { campaign: w.campaign, page, at: 1, body: doc(paragraph(text("The keeper drinks"))) });
    // A body state one changed byte away from its JSON, and a secret's state of other words, each stored with a history.
    const stateOf = (body: unknown) => {
      const made = buildDocument(body as BodyJson, 7);
      const bytes = Buffer.from(Y.encodeStateAsUpdate(made));
      made.destroy();
      return bytes;
    };
    const flipped = stateOf(json);
    flipped[flipped.indexOf("Harbor")] = "J".charCodeAt(0);
    const other = stateOf(doc(paragraph(text("The keeper is sober"))));
    const [bodyHistory, secretHistory] = [randomUUID(), randomUUID()];
    await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page, flipped, bodyHistory, structCount(flipped)]);
    await owner.query("update page_secrets set ydoc = $3, ydoc_id = $4, ydoc_structs = $5, ydoc_build_structs = $5 where page_id = $1 and id = $2", [page, id, other, secretHistory, structCount(other)]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    const from = log.lines.length;

    const opened = await answer(dm, dm.open(page));
    const body = opened.body as Doc;
    const [secretDoc] = opened.secrets as SecretDoc[];
    assert.ok(contentOf(body.state!).includes("Harbor lights") && !contentOf(body.state!).includes("Jarbor"), "the JSON's text, not the state's");
    assert.ok(contentOf(secretDoc!.state!).includes("The keeper drinks") && !contentOf(secretDoc!.state!).includes("sober"));
    assert.ok(body.history !== bodyHistory && secretDoc!.history !== secretHistory, "each under a new history");
    const row = await storedPage(page);
    assert.equal(row.ydoc_id, body.history);
    assert.ok(!row.body_ydoc!.equals(flipped), "the build's store replaced the bytes");
    assert.equal(row.ydoc_structs, structCount(row.body_ydoc!));
    assert.equal(row.text_bytes, row.counted);
    const secretRow = (await storedSecrets(page)).get(id)!;
    assert.equal(secretRow.ydoc_id, secretDoc!.history);
    assert.equal(anchorIndex(row.body_ydoc!, secretRow.anchor), 1, "the anchor built again in the new body resolves to its at");
    assert.equal(anchorIndex(body.state!, secretDoc!.anchor!), 1);
    const lines = log.entries().filter((l) => l.msg === "document state differs from its JSON");
    assert.deepEqual(
      lines.map((l) => [l.pageId, l.secretId, l.code, l.level]),
      [
        [page, undefined, "differs", 40],
        [page, id, "differs", 40],
      ],
    );
    const written = log.lines.slice(from).join("");
    assert.ok(!written.includes("Harbor") && !written.includes("Jarbor") && !written.includes("keeper"), "no line holds the text");

    // Its next load takes what the build stored, which holds its JSON, as stored.
    dm.send({ t: "close", page });
    await until("the room unloaded", () => liveOf(app).rooms.size === 0);
    const again = (await answer(dm, dm.open(page))).body as Doc;
    assert.equal(again.history, body.history);
    assert.equal(log.entries().filter((l) => l.msg === "document state differs from its JSON").length, 2);
  });

  test("builds again from its JSON a stored state whose apply walks past the bound on Yjs's conflict loop, with a line naming the document alone (D-261225-34)", async () => {
    const w = await world();
    const dm = await connect(w, w.dm);
    const n = 600;
    const json = doc(paragraph(text("a" + "b".repeat(n + 1))));
    const page = await insertPage(owner, { campaign: w.campaign, body: json });
    // A crafted item for each of 600 writers after the paragraph's first letter, each right origin nearer than the last, which a
    // whole state applies in an order that walks every earlier one: 360,000 steps (conflicts.test.ts).
    const base = buildDocument(json as BodyJson, 7);
    const first = [...base.store.clients.get(7)!].find((s): s is Y.Item => s instanceof Y.Item && s.content instanceof Y.ContentString)!.id.clock;
    const bytes: number[] = [...lebOf(n)];
    for (let j = 0; j < n; j++) {
      const enc = new Y.UpdateEncoderV1();
      new Y.Item(Y.createID(1_000 + j, 0), null, Y.createID(7, first), null, Y.createID(7, first + n + 1 - j), null, null, new Y.ContentString("x")).write(enc, 0);
      bytes.push(1, ...lebOf(1_000 + j), 0, ...enc.toUint8Array());
    }
    bytes.push(0);
    const held = new Y.Doc();
    Y.applyUpdate(held, Y.encodeStateAsUpdate(base));
    Y.applyUpdate(held, Uint8Array.from(bytes));
    const costly = Buffer.from(Y.encodeStateAsUpdate(held));
    base.destroy();
    held.destroy();
    assert.throws(() => boundedApply(new Y.Doc(), costly), ConflictsPastBound, "the state walks past the bound");
    const history = randomUUID();
    await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page, costly, history, structCount(costly)]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    const from = log.lines.length;

    const started = performance.now();
    const body = (await answer(dm, dm.open(page))).body as Doc;
    assert.ok(performance.now() - started < 5_000, "the load stops at the bound");
    assert.ok(contentOf(body.state!).includes("abbb") && !contentOf(body.state!).includes("x"), "the JSON's text");
    assert.notEqual(body.history, history, "under a new history");
    const row = await storedPage(page);
    assert.equal(row.ydoc_id, body.history);
    assert.ok(!row.body_ydoc!.equals(costly), "the build's store replaced the bytes");
    const lines = log.entries().filter((l) => l.msg === "document state past the conflict bound");
    assert.deepEqual(lines.map((l) => [l.pageId, l.secretId, l.code, l.level]), [[page, undefined, "conflicts", 40]]);
    assert.ok(!log.lines.slice(from).join("").includes("abbb"), "no line holds the text");
  });

  test("builds again from its JSON a stored state whose apply passes the clock, with a line naming the document alone, and builds it without the clock (D-261225-38)", async () => {
    const w = await world();
    const json = doc(...Array.from({ length: 500 }, (_, i) => paragraph(text(`Harbor light ${i}`))));
    const page = await insertPage(owner, { campaign: w.campaign, body: json });
    const quiet: RoomLog = { warn: () => undefined, error: () => undefined };
    const first = await loadRoom(pool, quiet)(w.campaign, w.dm.account, page);
    assert.ok("room" in first && first.changed.has("body"), "the first load stored a build");
    const history = first.room.body.history;
    first.room.body.ydoc.destroy();
    const lines: Array<[string, unknown, unknown, unknown]> = [];
    const seen: RoomLog = { warn: (f, msg) => lines.push([msg, f.pageId, f.secretId, f.code]), error: (f, msg) => lines.push([msg, f.pageId, f.secretId, f.code]) };
    // A clock of no time at all, which the stored state's first items find spent.
    const again = await loadRoom(pool, seen, undefined, undefined, 0)(w.campaign, w.dm.account, page);
    assert.ok("room" in again && again.changed.has("body"), "built again and stored");
    assert.notEqual(again.room.body.history, history, "under a new history");
    assert.ok(again.room.body.ydoc.getXmlFragment(BODY_FRAGMENT).toString().includes("Harbor light 499"), "the JSON's text");
    again.room.body.ydoc.destroy();
    assert.deepEqual(lines, [["document state past the apply clock", page, undefined, "clock"]]);
    assert.equal((await storedPage(page)).ydoc_id, again.room.body.history);
  });

  test("takes the campaign's lock in shared mode before the page's row, so a leave's reader cleanup, which takes it alone and a secret's row before its page's, never deadlocks with it (ROOMS-OPUS-4)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    // A secret for the Player alone on the page, a stamp of the Player's there, and a value for the Player on another page.
    await insertSecret(owner, { campaign: w.campaign, page, audience: "chosen", readers: [w.player.account], at: 1, body: doc(paragraph(text("For one Player"))) });
    await owner.query("insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, $3)", [w.campaign, page, w.player.account]);
    const other = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const value = await insertTrueValue(owner, { campaign: w.campaign, page: other, part: "title", value: "Mira Vell", audience: "chosen", readers: [w.player.account] });
    const waiting = async () => Number((await owner.query<{ n: string }>("select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n);
    // Another session holds the value's row, so the Player's leave, whose cleanup runs in its own transaction, stops
    // there holding the secret's row, as a slow one would.
    const holder = await owner.connect();
    const leaver = await owner.connect();
    let leaving: Promise<string> | null = null;
    try {
      await holder.query("begin");
      await holder.query("select 1 from page_true_values where id = $1 for update", [value]);
      await leaver.query("begin");
      leaving = leaver.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, w.player.account]).then(
        () => "done",
        (err: unknown) => String((err as { code?: string }).code),
      );
      await until("the cleanup waits for the value's row", async () => (await waiting()) >= 1);
      const dm = await connect(w, w.dm);
      const o = dm.open(page);
      await until("the load waits too", async () => (await waiting()) >= 2);
      await holder.query("rollback");
      const left = await leaving;
      await leaver.query(left === "done" ? "commit" : "rollback");
      assert.equal(left, "done", "the leave ran to its end");
      assert.equal((await answer(dm, o)).t, "opened", "and so did the load");
      assert.equal((await owner.query("select 1 from reader_cleanups where campaign_id = $1", [w.campaign])).rowCount, 0, "the cleanup finished");
    } finally {
      await holder.query("rollback").catch(() => undefined);
      await leaving?.catch(() => undefined);
      await leaver.query("rollback").catch(() => undefined);
      holder.release();
      leaver.release();
    }
  });

  test("marks no work done in the request whose context runs it, though it commits (ROOMS-OPUS-16)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const done = await asOneRequest(async () => {
      const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(w.campaign, w.dm.account, page);
      assert.ok("room" in loaded && loaded.changed.has("body"), "the load stored a build");
      loaded.room.body.ydoc.destroy();
      return workDoneInRequest();
    });
    assert.equal(done, false);
  });

  test("loads nothing for a preview or a page in the trash, and stores nothing for them", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const trashed = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("In the trash"))), trashedAt: new Date() });
    const dm = await connect(w, w.dm);
    const preview = await answer(dm, dm.open(page, w.player.account));
    assert.equal(preview.mode, "read");
    assert.deepEqual({ history: (preview.body as Doc).history, state: (preview.body as Doc).state }, NO_STATE);
    const binned = await answer(dm, dm.open(trashed));
    assert.equal(binned.mode, "read");
    assert.equal(liveOf(app).rooms.size, 0);
    for (const id of [page, trashed]) assert.equal((await storedPage(id)).ydoc_id, null);
  });

  test("keeps the page's deleted IDs, but for an ID a secret of the page is stored under, as a save from milestone 4c can put one back (D-261222-18)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const back = await insertSecret(owner, { campaign: w.campaign, page, at: 1, body: doc(paragraph(text("Put back"))) });
    const gone = randomUUID();
    await owner.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1), ($1, $2, $4, 1)", [w.campaign, page, back, gone]);
    const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(w.campaign, w.dm.account, page);
    assert.ok("room" in loaded);
    assert.deepEqual([...loaded.room.deleted], [gone], "a stored secret wins");
    assert.deepEqual([...loaded.room.secrets.keys()], [back]);
  });

  test("counts each document toward its compaction bound, a build from its own state and a taken history from the build count stored beside it, so a reload never raises the bound (D-261222-40)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("The tide"))) });
    const id = await insertSecret(owner, { campaign: w.campaign, page, at: 1, body: doc(paragraph(text("He confessed at dawn"))) });
    const quiet = { warn: () => undefined, error: () => undefined };
    const jsonBytes = async () => {
      const { rows } = await owner.query<{ body: unknown; secret: unknown }>("select p.body, s.body as secret from pages p join page_secrets s on s.page_id = p.id where p.id = $1", [page]);
      return { body: Buffer.byteLength(JSON.stringify(rows[0]!.body)), secret: Buffer.byteLength(JSON.stringify(rows[0]!.secret)) };
    };
    const json = await jsonBytes();
    const read = (doc: RoomDoc | undefined) => (doc?.count === undefined ? undefined : { build: doc.count.build, json: doc.count.json, bytes: doc.count.bytes });
    const first = await loadRoom(pool, quiet)(w.campaign, w.dm.account, page);
    assert.ok("room" in first);
    let body = await storedPage(page);
    let secrets = await storedSecrets(page);
    assert.deepEqual(read(first.room.body), { build: body.ydoc_build_structs, json: json.body, bytes: body.body_ydoc!.length });
    assert.deepEqual(read(first.room.secrets.get(id)), { build: secrets.get(id)!.ydoc_build_structs, json: json.secret, bytes: secrets.get(id)!.ydoc!.length });
    first.room.body.ydoc.destroy();
    for (const s of first.room.secrets.values()) s.ydoc.destroy();

    // A history edits grew stores more structs than it began with. Its stored build count is what bounds it.
    await owner.query("update pages set ydoc_build_structs = 2 where id = $1", [page]);
    await owner.query("update page_secrets set ydoc_build_structs = 3 where id = $1", [id]);
    const again = await loadRoom(pool, quiet)(w.campaign, w.dm.account, page);
    assert.ok("room" in again && again.changed.size === 0);
    assert.deepEqual(read(again.room.body), { build: 2, json: json.body, bytes: body.body_ydoc!.length });
    assert.deepEqual(read(again.room.secrets.get(id)), { build: 3, json: json.secret, bytes: secrets.get(id)!.ydoc!.length });
    again.room.body.ydoc.destroy();
    for (const s of again.room.secrets.values()) s.ydoc.destroy();
    body = await storedPage(page);
    secrets = await storedSecrets(page);
    assert.deepEqual([body.ydoc_build_structs, secrets.get(id)!.ydoc_build_structs], [2, 3], "the load writes no build count");
  });
});

describe("what an open sends", () => {
  test("for a tab holding the same history, only what it lacks, from the room and from what is stored, and the whole state for another history", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = (await answer(dm, dm.open(page))).body as Doc;
    const player = await connect(w, w.player);
    const whole = (await answer(player, player.open(page))).body as Doc;
    assert.equal(whole.diff, undefined);
    player.send({ t: "close", page });
    const have = { body: { history: built.history!, sv: built.sv } };
    const lacking = (await answer(player, player.open(page, undefined, have))).body as Doc;
    assert.equal(lacking.diff, true);
    assert.equal(lacking.history, built.history);
    assert.ok(Buffer.from(lacking.state!, "base64").length < Buffer.from(whole.state!, "base64").length, "nothing the tab holds is sent again");
    const tab = decoded(whole.state!);
    Y.applyUpdate(tab, Buffer.from(lacking.state!, "base64"));
    assert.equal(tab.getXmlFragment(BODY_FRAGMENT).toString(), contentOf(whole.state!));
    tab.destroy();
    player.send({ t: "close", page });
    const other = (await answer(player, player.open(page, undefined, { body: { history: randomUUID(), sv: built.sv } }))).body as Doc;
    assert.equal(other.diff, undefined, "another history takes the whole state");
    assert.equal(contentOf(other.state!), contentOf(whole.state!));
    // With the room unloaded the stored state answers alike.
    player.send({ t: "close", page });
    dm.send({ t: "close", page });
    await until("the room unloaded", () => liveOf(app).rooms.size === 0);
    const stored = (await answer(player, player.open(page, undefined, have))).body as Doc;
    assert.equal(stored.diff, true);
    assert.equal(stored.history, built.history);
    assert.equal(stored.sv, built.sv);
  });
});

describe("an open whose have holds a state vector that does not decode", () => {
  test("closes 4003, the peer's fault, with no error line (ROOMS-OPUS-14)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = (await answer(dm, dm.open(page))).body as Doc;
    dm.send({ t: "close", page });
    const errors = log.entries().filter((l) => (l.level as number) >= 50).length;
    // Base64 whose one byte promises more of its count than follows.
    dm.open(page, undefined, { body: { history: built.history!, sv: "/w==" } });
    assert.equal((await dm.closed).code, 4003);
    assert.equal(log.entries().filter((l) => (l.level as number) >= 50).length, errors, "nothing for the server's own log of faults");
  });
});

describe("an open of a page at the cap of secrets", () => {
  test(`names in have what fits one frame, so its socket stays open, and each document left out arrives whole and right (ROOMS-OPUS-13)`, async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const ids: string[] = [];
    for (let i = 0; i < SECRETS_MAX; i++) ids.push(await insertSecret(owner, { campaign: w.campaign, page, at: 0, place: i, body: doc(paragraph(text(`Secret number ${i}`))) }));
    const dm = await connect(w, w.dm);
    const first = await answer(dm, dm.open(page));
    const docs = [["body", first.body as Doc] as const, ...(first.secrets as SecretDoc[]).map((x) => [x.id, x] as const)];
    assert.deepEqual(docs.slice(1).map(([id]) => id), ids);
    dm.send({ t: "close", page });
    // The tab's vectors name clients of its own beside the room's, as a tab several people wrote in holds them.
    const held = docs.map(([id, d]) => {
      const tab = decoded(d.state!);
      for (let c = 1; c <= 5; c++) {
        tab.clientID = 1_000 + c;
        tab.getMap("tab").set("k", c);
      }
      const sv = Buffer.from(Y.encodeStateVector(tab)).toString("base64");
      tab.destroy();
      return [id, { history: d.history!, sv }] as const;
    });
    const msg = openMessage({ page, o: 0 }, held);
    assert.ok(Buffer.byteLength(JSON.stringify(msg)) <= MAX_FRAME_BYTES);
    const named = new Set(Object.keys(msg.have ?? {}));
    assert.ok(named.has("body") && named.size < docs.length, `${named.size} of ${docs.length} named`);
    const again = await answer(dm, dm.open(page, undefined, msg.have));
    assert.equal(again.t, "opened", "the frame fit");
    const answered = [["body", again.body as Doc] as const, ...(again.secrets as SecretDoc[]).map((x) => [x.id, x] as const)];
    for (const [i, [id, d]] of answered.entries()) {
      const whole = docs[i]![1];
      assert.equal(d.history, whole.history, id);
      if (named.has(id)) {
        assert.equal(d.diff, true, `${id} named, so only what the tab lacks`);
      } else {
        assert.equal(d.diff, undefined, `${id} left out, so whole`);
        assert.equal(contentOf(d.state!), contentOf(whole.state!), `${id} as the room holds it`);
        assert.ok(contentOf(d.state!).includes(`Secret number ${i - 1}`));
      }
    }
    await settled(dm);
    assert.equal(dm.ws.readyState, WebSocket.OPEN);
  });
});

describe("a room", () => {
  test("unloads after its last subscription in edit mode closes, and loads again as stored, under the same history", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const first = (await answer(dm, dm.open(page))).body as Doc;
    assert.equal(liveOf(app).rooms.size, 1);
    const row = await storedPage(page);
    dm.send({ t: "close", page });
    await until("the room unloaded", () => liveOf(app).rooms.size === 0);
    const again = (await answer(dm, dm.open(page))).body as Doc;
    assert.equal(again.history, first.history, "a load of a stored state gives no new history");
    const same = await storedPage(page);
    assert.ok(same.body_ydoc!.equals(row.body_ydoc!));
    assert.equal(same.ydoc_build_structs, row.ydoc_build_structs, "a reload never raises the build count");
  });

  test("unloads after its time when the open that loaded it closed during the load (ROOMS-ASTRA-05, ROOMS-OPUS-10)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    // The page's row held in another transaction keeps the load waiting, so the close comes during it.
    const blocker = await owner.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from pages where id = $1 for update", [page]);
      dm.open(page);
      await until("the load waits for the page's row", async () => (await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount! > 0);
      dm.send({ t: "close", page });
      await blocker.query("commit");
    } finally {
      blocker.release();
    }
    await until("the room loaded", () => liveOf(app).rooms.get(w.campaign, page) !== null);
    await until("the room unloaded", () => liveOf(app).rooms.get(w.campaign, page) === null, LEFT_MS * 10);
    assert.ok(!dm.messages.some((m) => m.t === "opened"), "the closed open joined nothing");
  });

  test("an open whose load read a save that committed after its own read reads its access again, so it opens at the save's revision with the secret the save added (ROOMS-OPUS-6)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const added = randomUUID();
    const waiting = async () => Number((await owner.query<{ n: string }>("select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n);
    // The page's row held in another transaction keeps the save waiting, which nothing holds yet, so it takes no hold,
    // and the open's load queues behind it after the open's read.
    const blocker = await owner.connect();
    let o = -1;
    let saving: ReturnType<typeof call> | null = null;
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from pages where id = $1 for update", [page]);
      saving = call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: 0, saveId: randomUUID(), doc: doc(paragraph(text("Harbor lights")), secret(added, paragraph(text("The keeper lies")))) });
      await until("the save waits for the page's row", async () => (await waiting()) >= 1);
      o = dm.open(page);
      await until("the load waits too", async () => (await waiting()) >= 2);
      await blocker.query("commit");
    } finally {
      blocker.release();
    }
    const saved = await saving!;
    assert.equal(saved.statusCode, 200, saved.body);
    const opened = await answer(dm, o);
    assert.equal(opened.t, "opened");
    assert.equal(opened.rev, 1, "the revision the room holds");
    assert.deepEqual((opened.secrets as SecretDoc[]).map((x) => x.id), [added], "with the secret the save added");
    assert.ok(contentOf((opened.secrets as SecretDoc[])[0]!.state!).includes("keeper"));
  });

  test("a save to a page a room holds holds the page, and the room loads again from what the save stored, with reset to every subscription holding a document whose JSON the save changed, none for a secret it sent unchanged, and a deleted secret taken away (D-261225-6)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const kept = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Kept secret"))) });
    const gone = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, place: 1, body: doc(paragraph(text("Cut secret"))) });
    const changed = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, place: 2, body: doc(paragraph(text("Old words"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    const [dmFrom, playerFrom] = [dm.messages.length, player.messages.length];
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, {
      baseRev: built.rev,
      saveId: randomUUID(),
      doc: doc(paragraph(text("Tide changed")), secret(kept, paragraph(text("Kept secret"))), secret(changed, paragraph(text("New words")))),
      deleted: [gone],
    });
    assert.equal(saved.statusCode, 200, saved.body);
    await settled(player);
    await settled(dm);
    const row = await storedPage(page);
    assert.notEqual(row.ydoc_id, (built.body as Doc).history, "the save dropped the old history and the room's load gave a new one");
    assert.ok(row.ydoc_id !== null && contentOf(row.body_ydoc!.toString("base64")).includes("Tide changed"));
    for (const [s, from] of [
      [player, playerFrom],
      [dm, dmFrom],
    ] as const) {
      const after = s.messages.slice(from);
      const resets = after.filter((m) => m.t === "reset");
      assert.deepEqual(
        resets.map((m) => m.doc),
        ["body", changed],
        "the body and the changed secret, each once, and nothing for the one sent unchanged",
      );
      assert.equal(resets[0]!.history, row.ydoc_id);
      assert.ok(contentOf(resets[0]!.state as string).includes("Tide changed"));
      const removed = after.find((m) => m.t === "update" && ((m.secrets as { remove?: string[] }).remove ?? []).includes(gone));
      assert.ok(removed, "an update took the deleted secret away");
      assert.ok(!after.some((m) => m.t === "closed"), "no subscription closed");
    }
    const secrets = await storedSecrets(page);
    assert.ok(!secrets.has(gone));
    const keptDoc = (built.secrets as SecretDoc[]).find((d) => d.id === kept)!;
    assert.equal(secrets.get(kept)!.ydoc_id, keptDoc.history, "the secret sent unchanged keeps its history");
  });

  test("a reader of a document whose state the counting marked unreadable, under a history, stays at a recheck, since the open and the recheck read the same history (ROOMS-OPUS-12)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = (await answer(dm, dm.open(page))).body as Doc;
    dm.send({ t: "close", page });
    await until("the room unloaded", () => liveOf(app).rooms.get(w.campaign, page) === null);
    await owner.query("update pages set ydoc_structs = -1 where id = $1", [page]);
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.deepEqual({ history: (read.body as Doc).history, state: (read.body as Doc).state }, { history: built.history, state: null }, "no state to take, and the history all the same");
    const before = player.messages.length;
    await liveOf(app).pages.recheck(w.campaign, [...liveOf(app).sockets].filter((s) => s.campaign === w.campaign), page);
    await settled(player);
    assert.deepEqual(player.messages.slice(before).filter((m) => m.page === page), [], "nothing changed, so nothing goes");
  });

  test("a subscription holding a document a write outside any room gave another history closes busy at that write's recheck", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    dm.send({ t: "close", page });
    await until("the room unloaded", () => liveOf(app).rooms.size === 0);
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.equal((read.body as Doc).history, (built.body as Doc).history, "the reader took the stored state");
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: built.rev, saveId: randomUUID(), doc: doc(paragraph(text("Tide changed"))) });
    assert.equal(saved.statusCode, 200, saved.body);
    await settled(player);
    const last = player.messages.filter((m) => m.page === page).at(-1)!;
    assert.deepEqual(last, { t: "closed", page, o: read.o, why: "busy", retry: BUSY_RETRY_S }, "its tab opens the page again");
    const again = await answer(player, player.open(page));
    const after = await storedPage(page);
    assert.ok(after.ydoc_id !== null && after.ydoc_id !== (built.body as Doc).history, "the save gave the body a new history");
    assert.deepEqual({ history: (again.body as Doc).history, state: (again.body as Doc).state }, { history: after.ydoc_id, state: null }, "the save left no state, so the reader keeps the JSON it reads, under the history that names it");
  });

  test("an open that finds the room holding other histories than its own read gives as stored, as a write no recheck followed leaves it, has the page rechecked and answers busy, and the next open takes what is stored (ROOMS-OPUS-2)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    assert.ok(contentOf((built.body as Doc).state!).includes("Harbor lights"));
    // A write of the body no recheck followed, as a recheck whose read failed or a save that took no hold leaves the room.
    await owner.query(
      `update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = gen_random_uuid(), ydoc_structs = null, ydoc_build_structs = null where id = $1`,
      [page, JSON.stringify(doc(paragraph(text("Tide changed"))))],
    );
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    const player = await connect(w, w.player);
    const first = await answer(player, player.open(page));
    assert.deepEqual(first, { t: "closed", page, o: first.o, why: "busy", retry: BUSY_RETRY_S }, "no text from before the write");
    await settled(dm);
    const reset = dm.messages.find((m) => m.t === "reset" && m.doc === "body");
    assert.ok(reset && contentOf(reset.state as string).includes("Tide changed"), "the recheck loaded the room again for the DM who edits it");
    const again = await answer(player, player.open(page));
    assert.equal(again.t, "opened");
    assert.ok(contentOf((again.body as Doc).state!).includes("Tide changed"));
    assert.equal((again.body as Doc).history, (await storedPage(page)).ydoc_id);
  });

  test("a recheck sends a room it loads again by the access it reads after, so a secret a write hides never reaches its old reader with the text a write no recheck followed gave it (ROOMS-OPUS-3, ROOMS-FABLE-2)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const cult = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("The cult meets at dusk"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.deepEqual((read.secrets as SecretDoc[]).map((x) => x.id), [cult]);
    // The secret's text changes with no recheck after it, so the room holds the text from before.
    await owner.query(
      "update page_secrets set body = $3::jsonb, ydoc = null, ydoc_id = gen_random_uuid(), ydoc_structs = null, ydoc_build_structs = null where page_id = $1 and id = $2",
      [page, cult, JSON.stringify(doc(paragraph(text("The cult meets at dawn"))))],
    );
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    const before = player.messages.length;
    assert.equal((await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms", item: { kind: "secret", id: cult } })).statusCode, 200);
    await settled(player);
    const after = player.messages.slice(before).filter((m) => m.page === page);
    assert.deepEqual(after.map((m) => m.t), ["update"], "the secret goes, and no reset of it first");
    assert.deepEqual((after[0]!.secrets as { remove?: string[] }).remove, [cult]);
    await settled(dm);
    const reset = dm.messages.find((m) => m.t === "reset" && m.doc === cult);
    assert.ok(reset && contentOf(reset.state as string).includes("dawn"), "the DM, who still reads it, takes the reload");
  });

  test("a first load's reset reaches a reader with the page's facts, read again, when a save that took no hold put a link in before the load and its recheck comes after (ROOMS-ASTRA-02, ROOMS-OPUS-19)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const target = await insertPage(owner, { campaign: w.campaign, audience: "party", title: "The Lighthouse" });
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.deepEqual((read.facts as { links: Record<string, unknown> }).links, {});
    // The save's first ask answers as it would before the Player's open, so it takes no hold, and the recheck it
    // queues after its commit waits until the DM's open has loaded the room.
    const { holds } = liveOf(app);
    const live = holds.live.bind(holds);
    const recheckSoon = holds.recheckSoon.bind(holds);
    let asks = 0;
    const queued: Array<() => void> = [];
    holds.live = (c: string, pg: string) => (asks++ === 0 ? false : live(c, pg));
    holds.recheckSoon = (c: string, pg: string) => void queued.push(() => recheckSoon(c, pg));
    const from = player.messages.length;
    const handle = randomUUID();
    try {
      const linked = doc(paragraph(text("Harbor lights by "), { type: "pageMention", attrs: { link: handle, text: "The Lighthouse" } }));
      const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: 0, saveId: randomUUID(), doc: linked, newLinks: { [handle]: target } });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(queued.length, 1, "the save queued its recheck");
      const dm = await connect(w, w.dm);
      assert.equal((await answer(dm, dm.open(page))).t, "opened");
      await settled(player);
    } finally {
      delete (holds as unknown as { live?: unknown }).live;
      delete (holds as unknown as { recheckSoon?: unknown }).recheckSoon;
    }
    for (const run of queued) run();
    await settled(player);
    const after = player.messages.slice(from).filter((m) => m.page === page);
    assert.deepEqual(after.map((m) => [m.t, m.doc]), [["reset", "body"], ["update", undefined]], "the reset, then the facts");
    assert.deepEqual(Object.keys((after[1]!.facts as { links: Record<string, unknown> }).links), [handle], "the new link, with its entry");
  });

  test("a reload's reset brings the page's facts where a document's change moved them, none where it left them, and a hidden secret's change sends nothing (ROOMS-ASTRA-02)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const target = await insertPage(owner, { campaign: w.campaign, audience: "party", title: "The Lighthouse" });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 1, body: doc(paragraph(text("Only the DMs"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    const read = await answer(player, player.open(page));
    assert.deepEqual((read.facts as { links: Record<string, unknown> }).links, {});
    const before = player.messages.length;
    const handle = randomUUID();
    const linked = doc(paragraph(text("Harbor lights by "), { type: "pageMention", attrs: { link: handle, text: "The Lighthouse" } }), secret(hidden, paragraph(text("Only the DMs"))));
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: built.rev, saveId: randomUUID(), doc: linked, newLinks: { [handle]: target } });
    assert.equal(saved.statusCode, 200, saved.body);
    await settled(player);
    const after = player.messages.slice(before).filter((m) => m.page === page);
    assert.deepEqual(after.map((m) => [m.t, m.doc]), [["reset", "body"], ["update", undefined]]);
    const links = (after[1]!.facts as { links: Record<string, { title?: string }> }).links;
    assert.deepEqual(Object.keys(links), [handle], "the new link, with its entry");
    // A save of the body's words alone sends the reset and no facts, since they are the same.
    const words = player.messages.length;
    const reworded = doc(paragraph(text("Harbor lights, dim, by "), { type: "pageMention", attrs: { link: handle, text: "The Lighthouse" } }), secret(hidden, paragraph(text("Only the DMs"))));
    const wordsSave = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: (built.rev as number) + 1, saveId: randomUUID(), doc: reworded });
    assert.equal(wordsSave.statusCode, 200, wordsSave.body);
    await settled(player);
    assert.deepEqual(player.messages.slice(words).filter((m) => m.page === page).map((m) => [m.t, m.doc]), [["reset", "body"]]);
    // A save of the secret the Player cannot read alone, with a link of its own: nothing reaches the Player.
    const quiet = player.messages.length;
    const other = randomUUID();
    const inHidden = doc(paragraph(text("Harbor lights, dim, by "), { type: "pageMention", attrs: { link: handle, text: "The Lighthouse" } }), secret(hidden, paragraph(text("Only the DMs, at "), { type: "pageMention", attrs: { link: other, text: "The Lighthouse" } })));
    const hiddenSave = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: (built.rev as number) + 2, saveId: randomUUID(), doc: inHidden, newLinks: { [other]: target } });
    assert.equal(hiddenSave.statusCode, 200, hiddenSave.body);
    await settled(player);
    assert.deepEqual(player.messages.slice(quiet).filter((m) => m.page === page), [], "the hidden secret's change sends the Player nothing");
  });

  test("a reader of a page no one loaded hears of each write that changes the JSON it reads, a save's and a hide's rewrite, again after it opens the page anew, and of none that changes only a secret it cannot read (ROOMS-ASTRA-01)", async () => {
    const w = await world();
    const made = async (title: string) => ((await call(w, w.dm, "POST", "/pages", { type: "person", title })).json<{ page: { id: string } }>().page.id);
    const person = await made("Mira Vell");
    const page = await made("The Docks");
    for (const p of [person, page]) assert.equal((await call(w, w.dm, "POST", `/pages/${p}/audience`, { audience: "party" })).statusCode, 200);
    const player = await connect(w, w.player);
    const first = await answer(player, player.open(page));
    assert.deepEqual({ history: (first.body as Doc).history, state: (first.body as Doc).state }, NO_STATE, "a page no write and no load has touched has no history yet");
    const closedAt = async (o: unknown, why: string) => {
      await settled(player);
      assert.deepEqual(player.messages.filter((m) => m.page === page).at(-1), { t: "closed", page, o, why, retry: BUSY_RETRY_S }, why);
    };
    // A save that changes the body: the reader's tab opens the page again, though the body had no history before it.
    const handle = randomUUID();
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: 0, saveId: randomUUID(), doc: doc(paragraph(text("Ask "), { type: "pageMention", attrs: { link: handle, text: "Mira Vell" } })), newLinks: { [handle]: person } });
    assert.equal(saved.statusCode, 200, saved.body);
    await closedAt(first.o, "busy");
    const second = await answer(player, player.open(page));
    const named = await storedPage(page);
    assert.deepEqual({ history: (second.body as Doc).history, state: (second.body as Doc).state }, { history: named.ydoc_id, state: null });
    assert.ok(named.ydoc_id !== null);
    // A save that adds a secret only the DMs read leaves the body's JSON and history as they were, and the reader hears nothing.
    const quiet = player.messages.length;
    const added = randomUUID();
    const hidden = await call(w, w.dm, "POST", `/pages/${page}/body`, {
      baseRev: named.body_rev,
      saveId: randomUUID(),
      doc: doc(paragraph(text("Ask "), { type: "pageMention", attrs: { link: handle, text: "Mira Vell" } }), secret(added, paragraph(text("The DMs alone")))),
    });
    assert.equal(hidden.statusCode, 200, hidden.body);
    await settled(player);
    assert.deepEqual(player.messages.slice(quiet).filter((m) => m.page === page), [], "nothing for a save of a secret it cannot read");
    assert.equal((await storedPage(page)).ydoc_id, named.ydoc_id);
    // Shown to the party, the secret reaches the reader with no anchor, since its body has a history and no state
    // (STORED-DOCS-OPUS-11).
    assert.equal((await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "party", item: { kind: "secret", id: added } })).statusCode, 200);
    await settled(player);
    const shown = player.messages.filter((m) => m.page === page && m.t === "update").at(-1) as { secrets: { add?: SecretDoc[] } } | undefined;
    assert.deepEqual(shown?.secrets.add?.map((x) => [x.id, x.anchor, x.state]), [[added, undefined, null]]);
    // The hide's rewrite of the name in the body: the reader's tab opens the page again, so it never keeps the old name.
    assert.equal((await call(w, w.dm, "POST", `/pages/${person}/properties`, { alias: "The Harbormaster" })).statusCode, 200);
    await closedAt(second.o, "busy");
    const third = await answer(player, player.open(page));
    const hid = await storedPage(page);
    assert.ok(hid.ydoc_id !== null && hid.ydoc_id !== named.ydoc_id, "the rewrite gave the body a new history");
    assert.equal((third.body as Doc).history, hid.ydoc_id);
  });
});

describe("a room's stores, as the app wires them", () => {
  /**
   * Applies an edit to the room's document `id` and accepts it as `who`'s, from `tab` with the number `n`, in a task on
   * the campaign's executor, as an edit message would.
   */
  async function edit(w: World, who: TestSession, page: string, id: string, words: string, from: { tab?: string; n?: number } = {}): Promise<void> {
    const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
    const live = liveOf(app);
    const ran = await live.executors.run(w.campaign, SYSTEM, 0, async () => {
      const room = live.rooms.get(w.campaign, page);
      assert.ok(room, "the room is loaded");
      const held = id === "body" ? room.body : room.secrets.get(id)!;
      ((held.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, words);
      return live.rooms.accepted(room, { account: who.account, tab: from.tab ?? randomUUID(), n: from.n ?? 1, at: rows[0]!.at, docs: new Map([[id, { urgent: false }]]) });
    });
    assert.deepEqual(ran, { value: true });
  }

  const unloadedLines = (page: string) => log.entries().filter((l) => l.msg === "live store unloaded" && l.pageId === page);

  test("an accepted edit stores on its document's timer and the room stays loaded", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const before = await storedPage(page);
    await edit(w, w.dm, page, "body", "Old ");
    await until("the store", async () => (await storedPage(page)).body_rev > before.body_rev);
    const row = await storedPage(page);
    assert.ok(contentOf(row.body_ydoc!.toString("base64")).includes("Old Harbor lights"));
    assert.equal(row.ydoc_id, (built.body as Doc).history, "the store keeps the room's history");
    await settled(dm);
    assert.ok(!dm.messages.some((m) => m.t === "closed"), "no subscription closed");
    assert.ok(liveOf(app).rooms.get(w.campaign, page) !== null);
    assert.deepEqual(unloadedLines(page), []);
  });

  test("a store sends stored to each writer holding what it wrote, with the page's revision, the state vector stored and its tab's highest accepted edit, and nothing to a reader (section 5.8)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 0, body: doc(paragraph(text("Only the DMs"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const laptop = await connect(w, w.dm);
    await answer(laptop, laptop.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    const isStored = (m: Record<string, unknown>) => m.t === "stored" && (m.docs as Record<string, unknown>)[hidden] !== undefined;
    await edit(w, w.dm, page, hidden, "Old ", { tab: dm.tab!, n: 3 });
    await until("the store's word", () => dm.messages.some(isStored) && laptop.messages.some(isStored));
    const sv = Buffer.from(liveOf(app).rooms.get(w.campaign, page)!.secrets.get(hidden)!.storedSv).toString("base64");
    const rev = (await storedPage(page)).body_rev;
    assert.deepEqual(dm.messages.filter(isStored), [{ t: "stored", page, rev, docs: { [hidden]: { sv, n: 3 } } }]);
    assert.deepEqual(laptop.messages.filter(isStored), [{ t: "stored", page, rev, docs: { [hidden]: { sv } } }], "another tab with no edit accepted gets no number");
    await settled(player);
    assert.ok(!player.messages.some((m) => m.t === "stored" || m.t === "unstored"), "a reader hears nothing of a store");
  });

  test("a store refused for the DMs' budget sends unstored to each writer holding the document, and to a writer who opens it then, and stores on the retry once there is room (section 5.8, D-261222-140)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 0, body: doc(paragraph(text("Only the DMs"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    // The DMs' other pages fill their budget, as far as the store's check reads it.
    const fill = 256 * 1024 * 1024;
    await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [w.campaign, fill]);
    await edit(w, w.dm, page, hidden, "Old ");
    const word = { t: "unstored", page, doc: hidden, why: "page_space" };
    assert.deepEqual(await dm.next("unstored"), word);
    const laptop = await connect(w, w.dm);
    const o = laptop.open(page);
    assert.equal((await answer(laptop, o)).t, "opened");
    assert.deepEqual(await laptop.next("unstored"), word, "a writer who opens the page while the store is refused hears why");
    await owner.query("update page_bytes set bytes = bytes - $2 where campaign_id = $1 and owner_id is null", [w.campaign, fill]);
    const stored = await dm.next("stored", 15_000);
    assert.deepEqual(Object.keys(stored.docs as Record<string, unknown>), [hidden]);
    assert.ok(contentOf((await storedSecrets(page)).get(hidden)!.ydoc!.toString("base64")).includes("Old Only the DMs"));
    await settled(player);
    assert.ok(!player.messages.some((m) => m.t === "stored" || m.t === "unstored"), "a reader of the body alone hears nothing");
  });

  test("a store that meets the trash unloads the room, and only the subscriptions holding a document with unstored changes close busy", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 0, body: doc(paragraph(text("Only the DMs"))) });
    const dm = await connect(w, w.dm);
    const editing = await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    const reading = await answer(player, player.open(page));
    assert.equal(reading.t, "opened");
    await edit(w, w.dm, page, hidden, "Old ");
    // Trashed with no recheck after it, so the store is what meets it.
    await owner.query("update pages set trashed_at = now() where id = $1", [page]);
    await until("the room unloaded", () => liveOf(app).rooms.get(w.campaign, page) === null);
    await settled(dm);
    await settled(player);
    assert.deepEqual(dm.messages.filter((m) => m.t === "closed" && m.page === page), [{ t: "closed", page, o: editing.o, why: "busy", retry: BUSY_RETRY_S }]);
    assert.ok(!player.messages.some((m) => m.t === "closed"), "a reader of the body alone learns nothing of the secret's changes");
    const lines = unloadedLines(page);
    assert.equal(lines.length, 1);
    assert.deepEqual({ why: lines[0]!.why, closed: lines[0]!.closed, level: lines[0]!.level }, { why: "trashed", closed: 1, level: 40 });
  });

  test("a store that finds another revision closes the holders of its unstored documents busy and loads the room again in its own task, resetting the others", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 0, body: doc(paragraph(text("Only the DMs"))) });
    const dm = await connect(w, w.dm);
    const editing = await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    const from = player.messages.length;
    await edit(w, w.dm, page, hidden, "Old ");
    // A write of the body outside the room that no recheck followed, before the secret's timer.
    await owner.query(
      `update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = gen_random_uuid(), ydoc_structs = null, ydoc_build_structs = null where id = $1`,
      [page, JSON.stringify(doc(paragraph(text("Tide changed"))))],
    );
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    await until("the room reset", () => log.entries().some((l) => l.msg === "room reset" && l.pageId === page));
    await settled(dm);
    await settled(player);
    assert.deepEqual(dm.messages.filter((m) => m.t === "closed" && m.page === page), [{ t: "closed", page, o: editing.o, why: "busy", retry: BUSY_RETRY_S }]);
    const after = player.messages.slice(from);
    assert.ok(!after.some((m) => m.t === "closed"), "the reader stays");
    const resets = after.filter((m) => m.t === "reset");
    assert.deepEqual(
      resets.map((m) => m.doc),
      ["body"],
    );
    assert.ok(contentOf(resets[0]!.state as string).includes("Tide changed"));
    assert.equal(resets[0]!.history, (await storedPage(page)).ydoc_id, "the history the reload stored");
    const line = log.entries().find((l) => l.msg === "room reset" && l.pageId === page)!;
    assert.equal(line.why, "guard");
    assert.ok((line.bytes as number) > 0);
    assert.deepEqual(unloadedLines(page), [], "a changed store is no unload");
  });

  test("a save that leaves every document's JSON as it was gives the room its revision, so the room's next store stores and resets no one (Appendix J, the room's guard)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const kept = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Kept secret"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    const room = liveOf(app).rooms.get(w.campaign, page);
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: built.rev, saveId: randomUUID(), doc: doc(paragraph(text("Harbor lights")), secret(kept, paragraph(text("Kept secret")))), deleted: [] });
    assert.equal(saved.statusCode, 200, saved.body);
    const rev = (await storedPage(page)).body_rev;
    assert.ok(rev > (built.rev as number), "the save raised the revision");
    assert.equal((await storedPage(page)).ydoc_id, (built.body as Doc).history, "and kept the body's history");
    const [dmFrom, playerFrom] = [dm.messages.length, player.messages.length];
    await edit(w, w.dm, page, "body", "Old ");
    await until("the room's store", async () => (await storedPage(page)).body_rev > rev);
    assert.ok(contentOf((await storedPage(page)).body_ydoc!.toString("base64")).includes("Old Harbor lights"));
    await settled(dm);
    await settled(player);
    for (const [s, from] of [
      [dm, dmFrom],
      [player, playerFrom],
    ] as const) {
      assert.deepEqual(
        s.messages.slice(from).filter((m) => m.t === "reset" || m.t === "closed"),
        [],
        "no reset and no close",
      );
    }
    assert.ok(!log.entries().some((l) => l.msg === "room reset" && l.pageId === page), "the store's guard found no other revision");
    assert.equal(liveOf(app).rooms.get(w.campaign, page), room, "the same room");
  });

  /**
   * Three secrets of a page a DM's room holds, `moved` after the first block and `first` and `later` in that order after
   * the second, then a save of `content` in place of their order, with every document's JSON kept, then an edit of the
   * room's body and its store. Answers the secrets' order as stored after the save and after the store.
   */
  async function movedBySave(content: (ids: { moved: string; first: string; later: string }) => unknown[]): Promise<{ ids: { moved: string; first: string; later: string }; saved: string[]; stored: string[] }> {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const ids = {
      moved: await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, place: 0, body: doc(paragraph(text("Moved"))) }),
      first: await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 2, place: 0, body: doc(paragraph(text("First"))) }),
      later: await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 2, place: 1, body: doc(paragraph(text("Later"))) }),
    };
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const historiesOf = async () => [(await storedPage(page)).ydoc_id, ...[...(await storedSecrets(page)).values()].map((r) => r.ydoc_id).sort()];
    const histories = await historiesOf();
    const room = liveOf(app).rooms.get(w.campaign, page);
    const order = async () => {
      const { rows } = await owner.query<{ id: string }>("select id::text as id from page_secrets where page_id = $1 order by at, place", [page]);
      return rows.map((r) => r.id);
    };
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: built.rev, saveId: randomUUID(), doc: doc(...content(ids)), deleted: [] });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(await historiesOf(), histories, "every history stays");
    const afterSave = await order();
    await until("the room loaded again", () => ![room, null].includes(liveOf(app).rooms.get(w.campaign, page)));
    const rev = (await storedPage(page)).body_rev;
    await edit(w, w.dm, page, "body", "Old ");
    await until("the room's store", async () => (await storedPage(page)).body_rev > rev);
    assert.ok(contentOf((await storedPage(page)).body_ydoc!.toString("base64")).includes("Old Harbor lights"));
    return { ids, saved: afterSave, stored: await order() };
  }

  const keptSecret = (id: string, words: string) => secret(id, paragraph(text(words)));

  test("a save that moves a secret keeps every history and loads the room again, so the room's next store keeps the move", async () => {
    const { ids, saved, stored } = await movedBySave(({ moved, first, later }) => [paragraph(text("Harbor lights")), paragraph(text("Second")), keptSecret(first, "First"), keptSecret(later, "Later"), keptSecret(moved, "Moved")]);
    assert.deepEqual(saved, [ids.first, ids.later, ids.moved]);
    assert.deepEqual(stored, saved, "the room's store keeps the move");
  });

  test("a save that changes the order of two secrets beside one block keeps every history and loads the room again, so the room's next store keeps the order", async () => {
    const { ids, saved, stored } = await movedBySave(({ moved, first, later }) => [paragraph(text("Harbor lights")), keptSecret(moved, "Moved"), paragraph(text("Second")), keptSecret(later, "Later"), keptSecret(first, "First")]);
    assert.deepEqual(saved, [ids.moved, ids.later, ids.first]);
    assert.deepEqual(stored, saved, "the room's store keeps the order");
  });

  test("a save's hold stores the room before the save writes, so the room's edit is stored, no writer loses it, and a save from the revision before answers page_changed (section 6, rule 3)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const from = dm.messages.length;
    await edit(w, w.dm, page, "body", "Old ");
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: built.rev, saveId: randomUUID(), doc: doc(paragraph(text("Tide changed"))), deleted: [] });
    const row = await storedPage(page);
    assert.deepEqual([saved.statusCode, saved.json().error, saved.json().bodyRev], [409, "page_changed", row.body_rev], saved.body);
    assert.equal(row.body_rev, (built.rev as number) + 1, "the room's store alone");
    assert.ok(contentOf(row.body_ydoc!.toString("base64")).includes("Old Harbor lights"), "the room's edit is stored");
    assert.equal(row.ydoc_id, (built.body as Doc).history);
    await settled(dm);
    const after = dm.messages.slice(from);
    assert.deepEqual(
      after.filter((m) => m.t === "closed" || m.t === "reset"),
      [],
      "no writer loses the edit",
    );
    assert.deepEqual(
      after.filter((m) => m.t === "stored").map((m) => m.rev),
      [row.body_rev],
    );
  });

  test("a save sent again after its answer was lost answers its revision while the room holds an edit, which the room keeps and stores on its timer, and the room still stores first for another save (STORE-OPUS-8, STORE-FABLE-7)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    const built = await answer(dm, dm.open(page));
    const live = liveOf(app);
    const save = { baseRev: built.rev, saveId: randomUUID(), doc: doc(paragraph(text("Tide changed"))), deleted: [] };
    const first = await call(w, w.dm, "POST", `/pages/${page}/body`, save);
    assert.equal(first.statusCode, 200, first.body);
    const rev = first.json().bodyRev as number;
    await settled(dm);
    await until("the room loads again", () => live.rooms.get(w.campaign, page) !== null);
    const from = dm.messages.length;
    await edit(w, w.dm, page, "body", "Old ");
    const again = await call(w, w.dm, "POST", `/pages/${page}/body`, save);
    assert.deepEqual([again.statusCode, again.json().bodyRev], [200, rev], again.body);
    assert.equal((await storedPage(page)).body_rev, rev, "the room did not store first");
    await until("the room's edit stored on its timer", async () => (await storedPage(page)).body_rev === rev + 1);
    assert.ok(contentOf((await storedPage(page)).body_ydoc!.toString("base64")).includes("Old Tide changed"));
    await settled(dm);
    const after = dm.messages.slice(from);
    assert.deepEqual(
      after.filter((m) => m.t === "closed" || m.t === "reset"),
      [],
      "no writer loses the edit",
    );
    // Another save, from the revision before the room's next edit, still meets the room's store first.
    await edit(w, w.dm, page, "body", "New ");
    const other = await call(w, w.dm, "POST", `/pages/${page}/body`, { ...save, saveId: randomUUID(), baseRev: rev + 1 });
    assert.deepEqual([other.statusCode, other.json().error], [409, "page_changed"], other.body);
    assert.equal((await storedPage(page)).body_rev, rev + 2, "the room's store alone");
  });

  /** A recheck of the whole campaign with no write before it, as a change of members, an audience or a role makes one. */
  async function recheckCampaign(w: World): Promise<void> {
    const live = liveOf(app);
    const ran = await live.executors.run(w.campaign, SYSTEM, 0, () => live.pages.recheck(w.campaign, [...live.sockets].filter((s) => s.campaign === w.campaign), null));
    assert.ok("value" in ran, JSON.stringify(ran));
  }

  const fillDmBudget = (w: World, bytes: number) => owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [w.campaign, bytes]);
  const FILL = 256 * 1024 * 1024;

  test("a recheck right after a load that built the body keeps the room, which keeps as stored the anchors that build wrote (STORE-FABLE-6)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Kept"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const live = liveOf(app);
    const room = live.rooms.get(w.campaign, page)!;
    const from = dm.messages.length;
    await recheckCampaign(w);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room");
    await settled(dm);
    assert.deepEqual(dm.messages.slice(from).filter((m) => m.t === "closed" || m.t === "reset"), []);
  });

  test("a recheck with no write before it, and a save of the same text, keep a room holding a secret an edit moved that no store has written, as while its store is refused for room, and the room stores the move once there is room (STORE-FABLE-6)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const moved = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Moved"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const live = liveOf(app);
    const room = live.rooms.get(w.campaign, page)!;
    await fillDmBudget(w, FILL);
    const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
    // The edit grows the body, so its store meets the full budget, and moves the secret after the second block, as an
    // edit of the body moves a secret's anchor.
    const ran = await live.executors.run(w.campaign, SYSTEM, 0, async () => {
      ((room.body.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "Old ");
      room.secrets.get(moved)!.anchor = anchorsIn(room.body.ydoc, [{ id: moved, at: 2 }]).get(moved)!;
      return live.rooms.accepted(room, { account: w.dm.account, tab: dm.tab!, n: 1, at: rows[0]!.at, docs: new Map([["body", { urgent: false }]]) });
    });
    assert.deepEqual(ran, { value: true });
    assert.deepEqual(await dm.next("unstored"), { t: "unstored", page, doc: "body", why: "page_space" });
    const from = dm.messages.length;
    await recheckCampaign(w);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room");
    // A save of the same text, the secret where it is stored, raises the revision and moves nothing.
    const same = await call(w, w.dm, "POST", `/pages/${page}/body`, {
      baseRev: (await storedPage(page)).body_rev,
      saveId: randomUUID(),
      doc: doc(paragraph(text("Harbor lights")), secret(moved, paragraph(text("Moved"))), paragraph(text("Second"))),
      deleted: [],
    });
    assert.equal(same.statusCode, 200, same.body);
    assert.equal((await storedSecrets(page)).get(moved)!.at, 1);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room after the save");
    await fillDmBudget(w, -FILL);
    await dm.next("stored", 15_000);
    assert.equal((await storedSecrets(page)).get(moved)!.at, 2, "the room's store writes the move");
    assert.ok(contentOf((await storedPage(page)).body_ydoc!.toString("base64")).includes("Old Harbor lights"));
    await settled(dm);
    assert.deepEqual(
      dm.messages.slice(from).filter((m) => m.t === "closed" || m.t === "reset"),
      [],
      "no writer loses the edit",
    );
    assert.deepEqual(unloadedLines(page), []);
  });

  test("a recheck with no write before it keeps a room holding a secret an edit added that no store has written, as while its store is refused for room, and the room stores the secret under its history once there is room, after which it counts like any other", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const live = liveOf(app);
    const room = live.rooms.get(w.campaign, page)!;
    await fillDmBudget(w, FILL);
    const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
    const [id, history] = [randomUUID(), randomUUID()];
    const scratch = buildDocument(doc(paragraph(text("Kept on the device"))) as BodyJson, drawClient());
    const first: StoreFirst = {
      edit: { account: w.dm.account, tab: dm.tab!, n: 1, at: rows[0]!.at, docs: new Map([[id, { urgent: false }]]) },
      scratches: new Map([[id, scratch]]),
      places: new Map([[id, { anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 0 }]]),
      histories: new Map([[id, history]]),
      took: new Set(),
      handles: new Map(),
      action: false,
    };
    // The take as the edit's wiring plays it for an added secret: the secret joins the room.
    const take = () => void room.secrets.set(id, { ydoc: scratch, history, storedSv: new Uint8Array([0]), ...first.places.get(id)! });
    const ran = await live.executors.run(w.campaign, w.dm.account, 0, () => live.rooms.storeFirst(room, first, take));
    assert.deepEqual(ran, { value: { unstored: "page_space" } });
    const from = dm.messages.length;
    await recheckCampaign(w);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room");
    // A save of the same text, from a tab that never held the secret, raises the revision and moves no secret it lists.
    const same = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: (await storedPage(page)).body_rev, saveId: randomUUID(), doc: doc(paragraph(text("Harbor lights"))), deleted: [] });
    assert.equal(same.statusCode, 200, same.body);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room after the save");
    await fillDmBudget(w, -FILL);
    await until("the retry's store", async () => (await storedSecrets(page)).has(id), 15_000);
    assert.equal((await storedSecrets(page)).get(id)!.ydoc_id, history);
    await settled(dm);
    assert.deepEqual(
      dm.messages.slice(from).filter((m) => m.t === "closed" || m.t === "reset"),
      [],
      "no writer loses the edit",
    );
    assert.deepEqual(unloadedLines(page), []);
    // Written now, the secret counts like any other: a save that deletes it loads the room again without it.
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: (await storedPage(page)).body_rev, saveId: randomUUID(), doc: doc(paragraph(text("Harbor lights"))), deleted: [id] });
    assert.equal(saved.statusCode, 200, saved.body);
    await until("the room loaded again", () => ![room, null].includes(live.rooms.get(w.campaign, page)));
    assert.ok(!live.rooms.get(w.campaign, page)!.secrets.has(id), "the save's deletion stands");
  });

  /**
   * An edit that adds a secret after the body's first block, stored first while the DMs' budget is full, so the room
   * takes it unstored. The take is the one the edit's wiring plays: the secret joins the room, and each writer's
   * subscription takes it as the relay's `update` leaves it.
   */
  async function addUnstored(w: World, page: string, dm: TestSocket): Promise<{ id: string; anchor: string }> {
    const live = liveOf(app);
    const room = live.rooms.get(w.campaign, page)!;
    await fillDmBudget(w, FILL);
    const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
    const [id, history] = [randomUUID(), randomUUID()];
    const scratch = buildDocument(doc(paragraph(text("Kept on the device"))) as BodyJson, drawClient());
    const anchor = anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!;
    const first: StoreFirst = {
      edit: { account: w.dm.account, tab: dm.tab!, n: 1, at: rows[0]!.at, docs: new Map([[id, { urgent: false }]]) },
      scratches: new Map([[id, scratch]]),
      places: new Map([[id, { anchor, place: 0 }]]),
      histories: new Map([[id, history]]),
      took: new Set(),
      handles: new Map(),
      action: false,
    };
    const take = () => {
      room.secrets.set(id, { ydoc: scratch, history, storedSv: new Uint8Array([0]), anchor, place: 0 });
      for (const s of live.sockets) {
        const sub = s.pages.get(page);
        if (sub?.mode !== "edit") continue;
        sub.secrets.push(id);
        sub.docs.set(id, history);
        sub.anchors.set(id, Buffer.from(anchor).toString("base64"));
      }
    };
    const ran = await live.executors.run(w.campaign, w.dm.account, 0, () => live.rooms.storeFirst(room, first, take));
    assert.deepEqual(ran, { value: { unstored: "page_space" } });
    return { id, anchor: Buffer.from(anchor).toString("base64") };
  }

  /** A second DM of the campaign. */
  async function secondDm(w: World): Promise<TestSession> {
    const dm = await signedIn(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [w.campaign, dm.account]);
    return dm;
  }

  const secretsOpened = (opened: Record<string, unknown>) => (opened.secrets as Array<{ id: string; anchor?: string }>).map((x) => [x.id, x.anchor]);
  const changes = (s: TestSocket, from: number) => s.messages.slice(from).filter((m) => m.t === "update" || m.t === "closed" || m.t === "reset");

  test("a recheck leaves a secret an edit added that no store has written with each writer holding it, a DM who opens then is given it with its refusal and a Player is not, and the retry's store tells each writer it stored (ROOMS-STORE-ASTRA-01, STORE-OPUS-2, STORE-FABLE-9)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const live = liveOf(app);
    const room = live.rooms.get(w.campaign, page)!;
    const added = await addUnstored(w, page, dm);
    const from = dm.messages.length;
    await recheckCampaign(w);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room");
    await settled(dm);
    assert.deepEqual(changes(dm, from), [], "the writer keeps the secret");
    const other = await connect(w, await secondDm(w));
    assert.deepEqual(secretsOpened(await answer(other, other.open(page))), [[added.id, added.anchor]]);
    assert.deepEqual(await other.next("unstored"), { t: "unstored", page, doc: added.id, why: "page_space" });
    const player = await connect(w, w.player);
    assert.deepEqual(secretsOpened(await answer(player, player.open(page))), [], "no stored audience names the secret yet");
    await fillDmBudget(w, -FILL);
    for (const s of [dm, other]) {
      const stored = await s.next("stored", 15_000);
      assert.ok(added.id in (stored.docs as Record<string, unknown>), "the store tells each writer holding the secret");
    }
    assert.ok((await storedSecrets(page)).has(added.id));
    await settled(dm);
    assert.deepEqual(changes(dm, from), []);
  });

  test("an unload whose store is refused for room ends each subscription holding a secret an edit added that no store has written, after a recheck kept it there (STORE-OPUS-2)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    const live = liveOf(app);
    const added = await addUnstored(w, page, dm);
    await recheckCampaign(w);
    const from = player.messages.length;
    await live.executors.run(w.campaign, SYSTEM, 0, async () => live.rooms.unload(w.campaign, page, "left"));
    const closed = await dm.next("closed");
    assert.deepEqual([closed.page, closed.why, closed.retry], [page, "busy", BUSY_RETRY_S], "its writer hears it lost");
    assert.deepEqual(unloadedLines(page).map((l) => [l.why, l.closed]), [["left", 1]]);
    await settled(player);
    assert.deepEqual(changes(player, from), [], "a reader never held the secret");
    assert.ok(!(await storedSecrets(page)).has(added.id));
    await fillDmBudget(w, -FILL);
  });

  test("a recheck leaves a secret an edit moved that no store has written where the room holds it, in the room's order, for each writer and each reader of it, one who opens then is given that place, and the retry's store moves nothing back (ROOMS-STORE-ASTRA-01, STORE-OPUS-2)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const moved = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Moved"))) });
    const kept = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 2, body: doc(paragraph(text("Kept"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const player = await connect(w, w.player);
    await answer(player, player.open(page));
    const live = liveOf(app);
    const room = live.rooms.get(w.campaign, page)!;
    await fillDmBudget(w, FILL);
    const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
    let fresh = "";
    // The edit grows the body, so its store meets the full budget, and moves the secret after the other one, past the
    // second block, which each holder of the two takes as the relay leaves it.
    const ran = await live.executors.run(w.campaign, SYSTEM, 0, async () => {
      ((room.body.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "Old ");
      const anchor = anchorsIn(room.body.ydoc, [{ id: moved, at: 2 }]).get(moved)!;
      fresh = Buffer.from(anchor).toString("base64");
      Object.assign(room.secrets.get(moved)!, { anchor, place: 1 });
      for (const s of live.sockets) {
        const sub = s.pages.get(page);
        if (sub === undefined) continue;
        sub.anchors.set(moved, fresh);
        sub.secrets = [kept, moved];
      }
      return live.rooms.accepted(room, { account: w.dm.account, tab: dm.tab!, n: 1, at: rows[0]!.at, docs: new Map([["body", { urgent: false }]]) });
    });
    assert.deepEqual(ran, { value: true });
    await dm.next("unstored");
    const from = { dm: dm.messages.length, player: player.messages.length };
    await recheckCampaign(w);
    assert.equal(live.rooms.get(w.campaign, page), room, "the same room");
    await settled(dm);
    await settled(player);
    assert.deepEqual(changes(dm, from.dm), [], "the writer keeps the relayed place");
    assert.deepEqual(changes(player, from.player), [], "the reader keeps the relayed place");
    const placed = [[kept, Buffer.from(room.secrets.get(kept)!.anchor).toString("base64")], [moved, fresh]];
    const other = await connect(w, await secondDm(w));
    assert.deepEqual(secretsOpened(await answer(other, other.open(page))), placed);
    const reader = await connect(w, w.player);
    assert.deepEqual(secretsOpened(await answer(reader, reader.open(page))), placed);
    await fillDmBudget(w, -FILL);
    await dm.next("stored", 15_000);
    const stored = await storedSecrets(page);
    assert.deepEqual([kept, moved].map((id) => [stored.get(id)!.at, stored.get(id)!.place]), [[2, 0], [2, 1]], "the room's store writes the move");
    for (const [s, at] of [[dm, from.dm], [player, from.player]] as const) {
      await settled(s);
      assert.deepEqual(changes(s, at), [], "no one is sent the stored place back");
    }
  });

  test("a loaded room gives each viewer a secret whose stored anchor resolves nowhere in the body at the index stored with it, in the page's stored order", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const kept = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("Kept"))) });
    const damaged = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 2, body: doc(paragraph(text("Damaged"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const live = liveOf(app);
    // The first load built the body and wrote each anchor from its index. The next load keeps the stored state, so it
    // takes the anchor written here, which no write of the app leaves, as it is.
    await live.executors.run(w.campaign, SYSTEM, 0, async () => live.rooms.unload(w.campaign, page, "left"));
    await owner.query("update page_secrets set anchor = '\\x01', at = 0 where page_id = $1 and id = $2", [page, damaged]);
    const other = await connect(w, await secondDm(w));
    await answer(other, other.open(page));
    assert.ok(live.rooms.get(w.campaign, page) !== null, "the second DM's open loaded the room again");
    const stored = await storedSecrets(page);
    const placed = [[damaged, "AQ=="], [kept, stored.get(kept)!.anchor.toString("base64")]];
    assert.deepEqual(secretsOpened(other.messages.find((m) => m.t === "opened" && m.page === page)!), placed);
    const player = await connect(w, w.player);
    assert.deepEqual(secretsOpened(await answer(player, player.open(page))), placed);
  });

  /** Moves a secret outside the room as a save writes a move: its index, its place and the anchor for that index in the stored body. */
  async function moveOutside(page: string, id: string, at: number): Promise<string> {
    const body = new Y.Doc();
    Y.applyUpdate(body, (await storedPage(page)).body_ydoc!);
    const anchor = Buffer.from(anchorsIn(body, [{ id, at }]).get(id)!);
    await owner.query("update page_secrets set at = $3, place = 0, anchor = $4 where page_id = $1 and id = $2", [page, id, at, anchor]);
    return anchor.toString("base64");
  }

  /** A page the party reads with two secrets the party reads and one only the DMs read, its room loaded by the DM's open. */
  async function threeSecrets(w: World) {
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const first = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1, body: doc(paragraph(text("First"))) });
    const moved = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 2, body: doc(paragraph(text("Moved"))) });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, audience: "dms", at: 2, place: 1, body: doc(paragraph(text("Only the DMs"))) });
    const dm = await connect(w, w.dm);
    await answer(dm, dm.open(page));
    const room = liveOf(app).rooms.get(w.campaign, page)!;
    assert.ok(room !== null);
    return { page, first, moved, hidden, dm, room };
  }

  test("an open of a page whose room a write outside it, which no recheck has followed yet, left with another order of the secrets its viewer reads rechecks the page and answers busy, and the next open takes the stored order (ROOMS-OPUS-2, STORE-OPUS-2)", async () => {
    const w = await world();
    const { page, first, moved, room } = await threeSecrets(w);
    const anchor = await moveOutside(page, moved, 0);
    const player = await connect(w, w.player);
    const closed = await answer(player, player.open(page));
    assert.deepEqual([closed.t, closed.why], ["closed", "busy"]);
    assert.ok(![room, null].includes(liveOf(app).rooms.get(w.campaign, page)), "the recheck loaded the room again under the DM");
    const stored = await storedSecrets(page);
    assert.deepEqual(secretsOpened(await answer(player, player.open(page))), [
      [moved, anchor],
      [first, stored.get(first)!.anchor.toString("base64")],
    ]);
  });

  test("a move outside the room of a secret an open's viewer may not read decides nothing for that open: it opens at once from the room, and hears nothing of it", async () => {
    const w = await world();
    const { page, first, moved, hidden, room } = await threeSecrets(w);
    await moveOutside(page, hidden, 0);
    const player = await connect(w, w.player);
    const opened = await answer(player, player.open(page));
    assert.equal(opened.t, "opened", "no busy");
    assert.equal(liveOf(app).rooms.get(w.campaign, page), room, "and no recheck");
    assert.deepEqual(secretsOpened(opened).map(([id]) => id), [first, moved]);
  });
});

test("builds a document past its bound again under a client the rooms drew (D-261222-152)", async () => {
  const w = await world();
  const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
  const dm = await connect(w, w.dm);
  await answer(dm, dm.open(page));
  const live = liveOf(app);
  const room = live.rooms.get(w.campaign, page)!;
  const build = live.rooms.counted(room, "body")!.build;
  const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
  // Two other clients taking turns, as edits leave the body, past its bound.
  const ran = await live.executors.run(w.campaign, SYSTEM, 0, async () => {
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(room.body.ydoc));
    const words = (other.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    for (let i = 0; heldStructs(room.body.ydoc) <= 2 * build + 128; i++) {
      other.clientID = 100 + (i % 2);
      words.insert(i % 3, "a");
      words.delete(i % 3, 1);
      Y.applyUpdate(room.body.ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(room.body.ydoc)));
    }
    other.destroy();
    return live.rooms.accepted(room, { account: w.dm.account, tab: dm.tab!, n: 1, at: rows[0]!.at, docs: new Map([["body", { urgent: false }]]) });
  });
  assert.deepEqual(ran, { value: true });
  const reset = await dm.next("reset", 15_000);
  assert.equal(reset.history, room.body.history);
  assert.ok(clientsOf(reset).every((n) => drawn.has(n)), "under a client the rooms drew");
  await settled(dm);
});
