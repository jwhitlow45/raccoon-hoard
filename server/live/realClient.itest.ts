import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import WebSocket from "ws";
import * as Y from "yjs";
import { CLIENT_ANSWER_MS, CLIENT_PING_MS, livePath } from "#shared/live/limits.ts";
import type { ClientMessage } from "#shared/live/messages.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { PageDocuments, type HeldDoc } from "../../client/live/pageDocuments.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { editorJson, jsonOf } from "../fixtures/liveStates.ts";
import { liveConfig, openSocket, ORIGIN, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { freshIp, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * The tab's real code against the real server over a real connection that
 * is slowed and cut (REAL-STORE-REAL-SOCKET, docs/design/m5-coediting.md,
 * sections 5.1 and 5.3, Appendix J): the page store of
 * client/live/pageDocuments.ts, fed by the connection of
 * client/live/connection.ts on a `ws` socket, through a TCP link in this
 * file that passes the server's bytes in small pieces, late, and drops
 * every connection when the test says. Nothing here stands in for the
 * client's outbox or socket. A Player's tab must end holding exactly what
 * is stored of every document it reads, under the histories the server
 * holds, with each anchor at its secret's index, after cuts in the middle
 * of a message and saves made while it was away, and never a byte of a
 * secret it cannot read.
 */

/** The connection's options this test sets, typed here: the module reads the browser's globals, which the server's program has no types for. */
type ConnectOptions = {
  url: string;
  session: () => Promise<string>;
  recheck: (signal: AbortSignal) => Promise<boolean>;
  ask: (signal: AbortSignal) => Promise<{ status: number; error: null; cap: null }>;
  onState: (state: { status: string }) => void;
  createSocket: (url: string) => unknown;
  onPage: (msg: Record<string, unknown>) => void;
};
type Connection = { send(msg: ClientMessage): boolean; dispose(): void };
const CONNECTION_MODULE = "../../client/live/connection.ts";
const { connectLive } = (await import(CONNECTION_MODULE)) as { connectLive: (opts: ConnectOptions) => Connection };

/** A secret's words no Player may read, searched for in every byte the tab holds. */
const CANARY = "Canary-only-the-DMs-7f3a";
/** How long a step may take on a loaded machine. */
const WAIT_MS = 20_000;
/**
 * How long a tab may take to come back after the link is cut. The cut's reset does not always reach the client's
 * socket, as a network that went away sends nothing either, and then only the client's own ping finds the link dead,
 * up to its interval and its wait for the answer after the cut.
 */
const BACK_MS = CLIENT_PING_MS + CLIENT_ANSWER_MS + WAIT_MS;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();
const sockets: TestSocket[] = [];
const links: SlowLink[] = [];
const connections: Connection[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const c of connections.splice(0)) c.dispose();
  for (const l of links.splice(0)) await l.close();
  for (const s of sockets.splice(0)) s.ws.terminate();
  await until("every socket closed", () => liveOf(app).sockets.size === 0, WAIT_MS);
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

/**
 * A TCP link to the app that passes the server's bytes on in pieces of
 * `piece` bytes, one every `gapMs`, while slow, and the client's at once,
 * and drops both ends of every connection at `cut()`.
 */
class SlowLink {
  readonly #server: net.Server;
  readonly #pairs = new Set<{ client: net.Socket; upstream: net.Socket; queued: () => number }>();
  gapMs = 0;
  piece = 1 << 30;
  /** The server's bytes passed to clients so far. */
  passed = 0;
  /** Writes of the server's bytes to clients so far, so a message that came in pieces shows it. */
  writes = 0;
  port = 0;

  private constructor(target: number) {
    this.#server = net.createServer((client) => {
      const upstream = net.connect(target, "127.0.0.1");
      const queue: Buffer[] = [];
      let timer: NodeJS.Timeout | null = null;
      const pump = () => {
        timer = null;
        const head = queue[0];
        if (!head || client.destroyed) return;
        const piece = head.subarray(0, this.piece);
        if (piece.length === head.length) queue.shift();
        else queue[0] = head.subarray(piece.length);
        client.write(piece);
        this.passed += piece.length;
        this.writes++;
        if (queue.length > 0) timer = setTimeout(pump, this.gapMs);
      };
      upstream.on("data", (data: Buffer) => {
        queue.push(data);
        if (timer === null) timer = setTimeout(pump, this.gapMs);
      });
      client.on("data", (data: Buffer) => upstream.write(data));
      const pair = { client, upstream, queued: () => queue.reduce((n, b) => n + b.length, 0) };
      this.#pairs.add(pair);
      const end = () => {
        if (timer !== null) clearTimeout(timer);
        client.destroy();
        upstream.destroy();
        this.#pairs.delete(pair);
      };
      for (const s of [client, upstream]) {
        s.on("close", end);
        s.on("error", end);
      }
    });
  }

  static async open(target: number): Promise<SlowLink> {
    const link = new SlowLink(target);
    await new Promise<void>((resolve) => link.#server.listen(0, "127.0.0.1", resolve));
    link.port = (link.#server.address() as AddressInfo).port;
    links.push(link);
    return link;
  }

  /** The server's bytes the link holds back, not yet passed to a client. */
  queued(): number {
    let n = 0;
    for (const p of this.#pairs) n += p.queued();
    return n;
  }

  /** Drops both ends of every connection, as a network that went away does, with nothing sent to either. */
  cut(): void {
    for (const p of [...this.#pairs]) {
      p.client.resetAndDestroy();
      p.upstream.resetAndDestroy();
    }
  }

  async close(): Promise<void> {
    this.cut();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

const doc = (...content: unknown[]) => ({ type: "doc", content });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string) => ({ type: "text", text: t });

type World = { campaign: string; dm: TestSession; player: TestSession };

async function world(): Promise<World> {
  const dm = await signedIn(owner);
  const player = await signedIn(owner);
  const campaign = await seedCampaign(owner, [
    [dm.account, "dm"],
    [player.account, "player"],
  ]);
  return { campaign, dm, player };
}

/** A DM's HTTP save of the page's whole document, as the editor sends it, with the revision it read. */
async function save(w: World, page: string, edit: (content: Array<Record<string, unknown>>) => Array<Record<string, unknown>>): Promise<void> {
  const headers = { "sec-fetch-site": "same-origin", cookie: w.dm.cookie, [PAGE_SESSION_HEADER]: w.dm.id };
  const read = await app.inject({ method: "GET", url: `/api/campaigns/${w.campaign}/pages/${page}`, remoteAddress: freshIp(), headers });
  assert.equal(read.statusCode, 200, read.body);
  const { page: p } = read.json<{ page: { body: { content: Array<Record<string, unknown>> }; secrets: Array<{ id: string; at: number; body: { content: unknown[] } }>; bodyRev: number } }>();
  // The editor's document: the body with each secret back at its index, as a block holding its own content.
  const content = [...p.body.content];
  for (const s of [...p.secrets].reverse()) content.splice(Math.min(s.at, content.length), 0, { type: "secret", attrs: { id: s.id }, content: s.body.content });
  const res = await app.inject({
    method: "POST",
    url: `/api/campaigns/${w.campaign}/pages/${page}/body`,
    remoteAddress: freshIp(),
    headers: { ...headers, "content-type": "application/json" },
    payload: JSON.stringify({ baseRev: p.bodyRev, saveId: randomUUID(), doc: doc(...edit(content)), newLinks: {} }),
  });
  assert.equal(res.statusCode, 200, res.body);
}

/** What is stored of a document, with its history, read as the owner. */
async function stored(page: string, id: string): Promise<{ json: unknown; history: string | null; at?: number }> {
  if (id === "body") {
    const { rows } = await owner.query<{ body: unknown; ydoc_id: string | null }>("select body, ydoc_id::text from pages where id = $1", [page]);
    return { json: rows[0]!.body, history: rows[0]!.ydoc_id };
  }
  const { rows } = await owner.query<{ body: unknown; ydoc_id: string | null; at: number }>("select body, ydoc_id::text, at from page_secrets where page_id = $1 and id = $2", [page, id]);
  return { json: rows[0]!.body, history: rows[0]!.ydoc_id, at: rows[0]!.at };
}

/** A Player's read of the page over HTTP, as the tab's page view makes it, or null when it failed. */
function readAs(w: World): (page: string) => Promise<Page | null> {
  return async (page) => {
    const res = await app.inject({ method: "GET", url: `/api/campaigns/${w.campaign}/pages/${page}`, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", cookie: w.player.cookie, [PAGE_SESSION_HEADER]: w.player.id } });
    return res.statusCode === 200 ? res.json<{ page: Page }>().page : null;
  };
}

/** A Player's tab on the real connection, straight to the app, with the store reading the page as `read` says. */
async function playerTab(w: World, read: (page: string) => Promise<Page | null>, events: string[] = []): Promise<{ tab: PageDocuments; shown: string[] }> {
  const ip = freshIp();
  let store: PageDocuments | null = null;
  let open = false;
  const connection = connectLive({
    url: `ws://127.0.0.1:${port}${livePath(w.campaign)}`,
    session: async () => w.player.id,
    recheck: async () => true,
    ask: async () => ({ status: 204, error: null, cap: null }),
    onState: (state) => {
      open = state.status === "open";
      if (open) store?.connected();
    },
    createSocket: (url) => new WebSocket(url, { headers: { cookie: w.player.cookie, origin: ORIGIN, "cf-connecting-ip": ip }, perMessageDeflate: false }),
    onPage: (msg) => {
      events.push(String(msg.t));
      store?.receive(msg);
    },
  });
  connections.push(connection);
  const shown: string[] = [];
  const tab: PageDocuments = new PageDocuments({
    send: (msg) => connection.send(msg),
    read: async (page) => {
      events.push("read");
      return read(page);
    },
    onChange: (page) => shown.push(JSON.stringify(tab.page(page)?.text ?? null)),
  });
  store = tab;
  await until("the welcome", () => open, WAIT_MS);
  return { tab, shown };
}

function stateOf(held: HeldDoc): string {
  return Buffer.from(Y.encodeStateAsUpdate(held.doc)).toString("base64");
}

/** Whether the tab holds, for each document its viewer reads, what is stored under the history stored, each anchor at its secret's index. */
async function holdsWhatIsStored(store: PageDocuments, page: string, reads: readonly string[]): Promise<boolean> {
  const held = store.page(page);
  if (!held?.body) return false;
  const body = await stored(page, "body");
  if (held.body.history !== body.history || JSON.stringify(jsonOf(stateOf(held.body))) !== JSON.stringify(editorJson(body.json))) return false;
  if (JSON.stringify([...held.secrets.keys()].sort()) !== JSON.stringify([...reads].sort())) return false;
  for (const id of reads) {
    const s = held.secrets.get(id)!;
    const want = await stored(page, id);
    if (!s.held || s.held.history !== want.history || JSON.stringify(jsonOf(stateOf(s.held))) !== JSON.stringify(editorJson(want.json))) return false;
    if (s.anchor === null) return false;
    const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(s.anchor, "base64")), held.body.doc);
    if (at?.type !== held.body.doc.getXmlFragment(BODY_FRAGMENT) || at.index !== want.at) return false;
  }
  return true;
}

/** Every byte the tab holds of the page: each document's state and each anchor. */
function heldBytes(store: PageDocuments, page: string): Buffer[] {
  const held = store.page(page);
  if (!held) return [];
  const docs = [held.body, ...[...held.secrets.values()].map((s) => s.held)].filter((d): d is HeldDoc => d !== null);
  return [...docs.map((d) => Buffer.from(Y.encodeStateAsUpdate(d.doc))), ...[...held.secrets.values()].flatMap((s) => (s.anchor === null ? [] : [Buffer.from(s.anchor, "base64")]))];
}

test("a Player's tab, the real store on the real connection, holds what is stored of every document it reads through a slowed link cut in the middle of messages", async () => {
  const w = await world();
  // A body of many lines, so each of its states crosses the slowed link in many pieces.
  const lines = Array.from({ length: 300 }, (_, i) => paragraph(text(`Line ${i} of the harbor log, long enough that the body takes room.`)));
  const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(...lines) });
  const shared = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 3, body: doc(paragraph(text("The ferry runs late"))) });
  const hidden = await insertSecret(owner, { campaign: w.campaign, page, audience: "dms", at: 2, body: doc(paragraph(text(CANARY))) });
  // A DM holding the page loads its room, which builds every document. The writer's side is not what this test holds.
  const dm = await openSocket({ port, campaign: w.campaign, cookie: w.dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
  sockets.push(dm);
  await dm.hello(w.dm);
  const o = dm.open(page);
  await until("the DM's open", () => dm.messages.some((m) => m.t === "opened" && m.o === o), WAIT_MS);

  const link = await SlowLink.open(port);
  const ip = freshIp();
  const welcomes: number[] = [];
  let store: PageDocuments | null = null;
  const connection = connectLive({
    url: `ws://127.0.0.1:${link.port}${livePath(w.campaign)}`,
    session: async () => w.player.id,
    recheck: async () => true,
    ask: async () => ({ status: 204, error: null, cap: null }),
    onState: (state) => {
      if (state.status !== "open") return;
      welcomes.push(Date.now());
      store?.connected();
    },
    createSocket: (url) => new WebSocket(url, { headers: { cookie: w.player.cookie, origin: ORIGIN, "cf-connecting-ip": ip }, perMessageDeflate: false }),
    onPage: (msg) => store?.receive(msg),
  });
  connections.push(connection);
  store = new PageDocuments({ send: (msg) => connection.send(msg), read: readAs(w) });
  const tab = store;
  await until("the welcome", () => welcomes.length === 1, WAIT_MS);
  tab.open(page);
  await until("the page as stored", () => holdsWhatIsStored(tab, page, [shared]), WAIT_MS);

  // Slowed: a save that changes the body sends the Player its new state in pieces, and the link drops while some are held back.
  link.gapMs = 4;
  link.piece = 256;
  const before = link.passed;
  await save(w, page, (content) => content.map((block, i) => (i === 0 ? paragraph(text("The first line, written again")) : block)));
  await until("the new body partway across", () => link.passed > before + 2048, WAIT_MS);
  const heldBack = link.queued();
  link.cut();
  assert.ok(heldBack > 0, "the link dropped with part of a message held back");
  // While the tab is away: the shared secret changes, and a block before it goes, moving its index.
  await save(w, page, (content) => content.map((block) => (block.type === "secret" && (block.attrs as { id: string }).id === shared ? { ...block, content: [paragraph(text("The ferry runs late tonight"))] } : block)));
  await save(w, page, (content) => content.filter((_, i) => i !== 1));
  await until("the tab back after the cut", () => welcomes.length >= 2, BACK_MS);
  await until("the page as stored after the cut", () => holdsWhatIsStored(tab, page, [shared]), WAIT_MS);
  assert.ok(link.writes > 100, "the states crossed the link in many pieces");

  // A cut with nothing changed: the tab opens again with the same histories and takes only what it lacked.
  const opens = welcomes.length;
  const historyBefore = tab.page(page)!.body!.history;
  const bodyDoc = tab.page(page)!.body!.doc;
  const bodyBytes = Y.encodeStateAsUpdate(bodyDoc).length;
  link.cut();
  await until("the tab back after the second cut", () => welcomes.length > opens, BACK_MS);
  const reopened = link.passed;
  await until("the page as stored after the second cut", () => holdsWhatIsStored(tab, page, [shared]), WAIT_MS);
  assert.equal(tab.page(page)!.body!.history, historyBefore, "the same history");
  assert.equal(tab.page(page)!.body!.doc, bodyDoc, "the same document");
  assert.ok(link.passed - reopened < bodyBytes / 4, `only what it lacked: ${link.passed - reopened} bytes against a body of ${bodyBytes}`);

  for (const bytes of heldBytes(tab, page)) assert.ok(!bytes.includes(Buffer.from(CANARY, "utf8")), "no byte of the DMs' secret");
  assert.ok(!tab.page(page)!.secrets.has(hidden));
});

test("a Player's tab shows a body no writer built from the page read over HTTP after its opened, never the text it read before a save hid a name (ROOMS-OPUS-18)", async () => {
  const w = await world();
  const name = "Vex Marlow";
  const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("The ferry runs late.")), paragraph(text(`The traitor is ${name}.`))) });
  // The text a tab read before it opened, the name in the open.
  assert.ok(JSON.stringify((await readAs(w)(page))?.body).includes(name));
  // A save while nothing holds the page, so it takes no hold and no room builds the body: the first line changes, and
  // the line naming the traitor becomes a secret only the DMs read.
  await save(w, page, (content) => [paragraph(text("The ferry runs late tonight.")), { type: "secret", attrs: { id: randomUUID() }, content: [content[1]] }]);
  const events: string[] = [];
  const { tab, shown } = await playerTab(w, readAs(w), events);
  tab.open(page);
  await until("the text read after the opened", () => (tab.page(page)?.text ?? null) !== null, WAIT_MS);
  assert.equal(tab.page(page)!.body, null, "no writer built the body, so it came with no state");
  assert.deepEqual(events, ["opened", "read"], "read once, after the opened");
  assert.ok(JSON.stringify(tab.page(page)!.text).includes("The ferry runs late tonight."), "the saved text");
  assert.ok(shown.every((t) => !t.includes(name)), "never the hidden name");
});

test("a Player's tab never shows a text read before a hide that landed between its opened and the read's answer, and reads the page again (ROOMS-OPUS-18)", async () => {
  const w = await world();
  const name = "Vex Marlow";
  const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: doc(paragraph(text("The ferry runs late.")), paragraph(text(`The traitor is ${name}.`))) });
  const http = readAs(w);
  // The first read takes its answer at once and hands it to the tab only after the hide landed.
  let release!: () => void;
  const hidden = new Promise<void>((resolve) => (release = resolve));
  let first: Page | null | undefined;
  let reads = 0;
  const read = async (p: string) => {
    const n = reads++;
    const answer = await http(p);
    if (n === 0) {
      first = answer;
      await hidden;
    }
    return answer;
  };
  const events: string[] = [];
  const { tab, shown } = await playerTab(w, read, events);
  tab.open(page);
  await until("the first read's answer, held back", () => first !== undefined, WAIT_MS);
  assert.ok(JSON.stringify(first).includes(name), "read before the hide");
  // The hide, while the Player holds the page: the line naming the traitor becomes a secret only the DMs read.
  await save(w, page, (content) => [content[0]!, { type: "secret", attrs: { id: randomUUID() }, content: [content[1]] }]);
  // The hide closes the subscription busy, and the page opens again and is read again. Only then does the first read
  // answer, late, as a slow network may deliver it.
  await until("the page opened again and read again", () => events.filter((t) => t === "opened").length >= 2 && JSON.stringify(tab.page(page)?.text ?? null).includes("The ferry runs late."), WAIT_MS);
  assert.ok(events.includes("closed"), "the hide closed the subscription busy");
  release();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(reads, 2, "read again after the hide, once");
  assert.ok(!JSON.stringify(tab.page(page)!.text).includes(name), "the text now");
  assert.ok(shown.every((t) => !t.includes(name)), "the text read before the hide never showed");
});
