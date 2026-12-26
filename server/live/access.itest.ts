import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { BUSY_RETRY_S, CLOSE } from "#shared/live/limits.ts";
import type { LiveFacts } from "#shared/live/messages.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { asOneRequest, workDoneInRequest } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { insertSession, liveConfig, openSocket, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { freshIp, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { readAccess } from "./pages.ts";
import { liveOf } from "./socket.ts";

/** The access read every open, recheck and 60-second check makes, by a name only its statement holds. */
const ACCESS_READ = /as secret_ids/;

/**
 * A query the test holds: the next one on the app's pool whose text
 * matches `pattern`, before it runs, until the test resolves `resume`.
 */
let gate: { pattern: RegExp; reached: () => void; resume: Promise<void>; fail?: boolean; skip?: number } | null = null;
/** Every access read the app's pool ran. */
let accessReads = 0;

/**
 * How the next hold's COMMIT on the app's pool loses its answer: `landed`
 * sends it and then fails as a cut connection would after Postgres applied
 * it, `unsent` fails before sending it. Only a transaction a hold watches
 * is touched, as in server/live/holds.itest.ts.
 */
let loseCommit: "landed" | "unsent" | null = null;
/** While set, the settle's clock runs a minute a reading, so a settle reads nothing within its bound and answers unknown. */
let settleBlind = false;
let blindClock = 0;

/** The app's pool, through which the test holds a query or loses a COMMIT. */
function gated(inner: pg.Pool): pg.Pool {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop !== "connect") return Reflect.get(target, prop, receiver);
      return async (...args: unknown[]) => {
        if (args.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...args);
        const client = await target.connect();
        // Set once this transaction read its record for a hold's watch, just before its COMMIT.
        let watched = false;
        return new Proxy(client, {
          get(c, p, r) {
            if (p !== "query") return Reflect.get(c, p, r);
            return async (...qargs: unknown[]) => {
              const [text] = qargs;
              const sql = typeof text === "string" ? text : "";
              const held = gate;
              if (ACCESS_READ.test(sql)) accessReads++;
              if (held && held.pattern.test(sql) && (held.skip ?? 0) > 0) held.skip!--;
              else if (held && held.pattern.test(sql)) {
                gate = null;
                held.reached();
                await held.resume;
                if (held.fail) throw new Error("the read failed");
              }
              if (sql.includes("pg_current_xact_id_if_assigned()")) watched = true;
              const lose = loseCommit;
              if (sql !== "commit" || lose === null || !watched) {
                if (sql === "commit" || sql === "rollback") watched = false;
                return (c.query as (...a: unknown[]) => unknown).apply(c, qargs);
              }
              loseCommit = null;
              watched = false;
              if (lose === "landed") await c.query("commit");
              throw new Error("connection lost before the COMMIT's answer");
            };
          },
        });
      };
    },
  });
}

/** Fails the next access read but `skip`, once it is reached. */
function failNextRead(skip = 0): Promise<void> {
  let reached!: () => void;
  const reachedP = new Promise<void>((resolve) => (reached = resolve));
  gate = { pattern: ACCESS_READ, reached, resume: Promise.resolve(), fail: true, skip };
  return reachedP;
}

/** Each held read's way on, which a test that fails before it lets go of one leaves to `afterEach`. */
const held: Array<() => void> = [];
/** Every socket a test opened, which `afterEach` ends. */
const opened: TestSocket[] = [];

/** Holds the next access read until the answer's `open()` is called. */
function holdNextRead(): { reached: Promise<void>; open: () => void } {
  let reached!: () => void;
  let open!: () => void;
  const reachedP = new Promise<void>((resolve) => (reached = resolve));
  const resume = new Promise<void>((resolve) => (open = resolve));
  held.push(open);
  gate = { pattern: ACCESS_READ, reached, resume };
  return { reached: reachedP, open };
}

/**
 * Pages opened over the socket and lost the moment access narrows
 * (docs/design/m5-coediting.md, sections 5.2, 5.9 and 5.10, section 12's
 * Access row): each viewer opening pages receives the documents the
 * policies give it, and each write of section 5.9 reaches every socket on
 * the page before anything else of the campaign runs.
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
  app = await buildApp({
    config: liveConfig(db.url),
    pool: gated(pool),
    log,
    dist: null,
    live: { settle: { pollMs: 20, now: () => (settleBlind ? (blindClock += 60_000) : Date.now()) } },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterEach(async () => {
  gate = null;
  loseCommit = null;
  settleBlind = false;
  for (const open of held.splice(0)) open();
  for (const s of opened.splice(0)) s.ws.terminate();
  await until("every socket closed", () => liveOf(app).sockets.size === 0);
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

function call(w: World, who: TestSession, method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
  return app.inject({
    method,
    url: `/api/campaigns/${w.campaign}${path}`,
    remoteAddress: freshIp(),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "sec-fetch-site": "same-origin", cookie: who.cookie, [PAGE_SESSION_HEADER]: who.id },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

describe("opening pages", () => {
  test("each viewer opens what the policies give it, with the secrets it reads, and a page it may not read answers gone", async () => {
    const w = await world();
    const dmPage = await insertPage(owner, { campaign: w.campaign });
    const partyPage = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page: partyPage });
    const shared = await insertSecret(owner, { campaign: w.campaign, page: partyPage, audience: "party", at: 1 });
    const dm = await connect(w, w.dm);
    const player = await connect(w, w.player);
    dm.open(partyPage);
    const opened = await dm.next("opened");
    assert.equal(opened.mode, "edit");
    assert.deepEqual(
      (opened.secrets as Array<{ id: string }>).map((x) => x.id),
      [hidden, shared],
    );
    assert.equal(typeof opened.rev, "number");
    const refused = player.open(dmPage);
    assert.deepEqual(await player.next("closed"), { t: "closed", page: dmPage, o: refused, why: "gone" });
    player.open(partyPage);
    const read = await player.next("opened");
    assert.equal(read.mode, "read");
    assert.equal(read.rev, undefined);
    assert.deepEqual(
      (read.secrets as Array<{ id: string }>).map((x) => x.id),
      [shared],
    );
    dm.ws.close();
    player.ws.close();
  });

  test("a fifth page answers too_many_pages, and a preview from a socket that is no DM's answers gone", async () => {
    const w = await world();
    const pages = await Promise.all([0, 1, 2, 3, 4].map(() => insertPage(owner, { campaign: w.campaign, audience: "party" })));
    const player = await connect(w, w.player);
    for (const page of pages.slice(0, 4)) {
      player.open(page);
      await player.next("opened");
    }
    const fifth = player.open(pages[4]!);
    assert.deepEqual(await player.next("closed"), { t: "closed", page: pages[4], o: fifth, why: "too_many_pages" });
    player.send({ t: "close", page: pages[0] });
    const preview = player.open(pages[4]!, "party");
    assert.deepEqual(await player.next("closed"), { t: "closed", page: pages[4], o: preview, why: "gone" });
    player.ws.close();
  });

  test("an open answered gone gives back its place, the page it replaced too, so the 4 stay free for pages the viewer reads", async () => {
    const w = await world();
    const hidden = await Promise.all([0, 1, 2, 3].map(() => insertPage(owner, { campaign: w.campaign, audience: "dms" })));
    const readable = await Promise.all([0, 1, 2, 3, 4].map(() => insertPage(owner, { campaign: w.campaign, audience: "party" })));
    const player = await connect(w, w.player);
    for (const id of hidden) {
      const o = player.open(id);
      assert.deepEqual(await player.next("closed"), { t: "closed", page: id, o, why: "gone" });
    }
    player.open(readable[0]!);
    assert.equal((await player.next("opened")).page, readable[0]);
    // A Player's preview is refused, and the page it would have replaced goes with it.
    const preview = player.open(readable[0]!, "party");
    assert.deepEqual(await player.next("closed"), { t: "closed", page: readable[0], o: preview, why: "gone" });
    for (const id of readable.slice(1)) {
      player.open(id);
      assert.equal((await player.next("opened")).page, id);
    }
    player.ws.close();
  });

  test("a DM's preview opens read-only with what the previewed viewer reads", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    await insertSecret(owner, { campaign: w.campaign, page });
    const shared = await insertSecret(owner, { campaign: w.campaign, page, audience: "party", at: 1 });
    const dm = await connect(w, w.dm);
    dm.open(page, w.player.account);
    const opened = await dm.next("opened");
    assert.equal(opened.mode, "read");
    assert.equal(opened.rev, undefined);
    assert.deepEqual(
      (opened.secrets as Array<{ id: string }>).map((x) => x.id),
      [shared],
    );
    dm.ws.close();
  });
});

test("the access read marks no work done in the request whose context runs it, its own view or a preview", async () => {
  // A socket's task runs in the async context of whatever request started the executor's turn, so a read there that marked work done would turn that request's later `429 busy` into a 500.
  const w = await world();
  const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
  const read = readAccess(pool);
  for (const preview of [null, "party"]) {
    const done = await asOneRequest(async () => {
      const found = await read(w.campaign, { account: w.dm.account, preview }, [page], (access) => [...access.keys()]);
      assert.ok(found?.access.has(page), String(preview));
      return workDoneInRequest();
    });
    assert.equal(done, false, String(preview));
  }
});

describe("a DM's preview", () => {
  test("closes gone when its DM becomes a Player", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const dm = await connect(w, w.dm);
    const preview = dm.open(page, w.player.account);
    assert.equal((await dm.next("opened")).mode, "read");
    // A second DM, so the first may stop being one.
    assert.equal((await call(w, w.dm, "POST", `/members/${w.viewer.account}/role`, { role: "dm" })).statusCode, 200);
    const demoted = await call(w, w.viewer, "POST", `/members/${w.dm.account}/role`, { role: "player" });
    assert.equal(demoted.statusCode, 200, demoted.body);
    assert.deepEqual(await dm.next("closed"), { t: "closed", page, o: preview, why: "gone" });
    dm.ws.close();
  });

  test("closes gone when its Player becomes a Viewer", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const dm = await connect(w, w.dm);
    const preview = dm.open(page, w.player.account);
    assert.equal((await dm.next("opened")).mode, "read");
    const changed = await call(w, w.dm, "POST", `/members/${w.player.account}/role`, { role: "viewer" });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(await dm.next("closed"), { t: "closed", page, o: preview, why: "gone" });
    dm.ws.close();
  });

  test("of a Player who leaves the campaign closes gone, and the DM's own page stays", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const own = await insertPage(owner, { campaign: w.campaign });
    const dm = await connect(w, w.dm);
    const preview = dm.open(page, w.player.account);
    assert.equal((await dm.next("opened")).mode, "read");
    dm.open(own);
    await dm.next("opened");
    const removed = await call(w, w.dm, "DELETE", `/members/${w.player.account}`, { endSharedInvites: false });
    assert.equal(removed.statusCode, 204, removed.body);
    assert.deepEqual(await dm.next("closed"), { t: "closed", page, o: preview, why: "gone" });
    assert.deepEqual(about(dm, own), ["opened"]);
    dm.ws.close();
  });

  test("of the party or of a Viewer: the party opens, a Viewer's account reads as no page", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const dm = await connect(w, w.dm);
    dm.open(page, "party");
    assert.equal((await dm.next("opened")).mode, "read");
    const other = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const viewerPreview = dm.open(other, w.viewer.account);
    assert.deepEqual(await dm.next("closed"), { t: "closed", page: other, o: viewerPreview, why: "gone" });
    dm.ws.close();
  });
});

describe("access narrowed", () => {
  test("a page hold's recheck whose read fails ends only the sockets that had the page open", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const other = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const player = await connect(w, w.player);
    const dm = await connect(w, w.dm);
    player.open(page);
    await player.next("opened");
    dm.open(other);
    await dm.next("opened");
    const failed = failNextRead();
    const hid = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms" });
    assert.equal(hid.statusCode, 200, hid.body);
    await failed;
    assert.equal((await player.closed).code, CLOSE.ended);
    assert.ok(log.entries().some((e) => e.msg === "membership recheck failed" && e.pageId === page));
    dm.send({ t: "ping" });
    await dm.next("pong");
    dm.ws.close();
  });

  test("hiding a page closes it gone for the Player, and a secret shared then hidden comes and goes", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const secret = await insertSecret(owner, { campaign: w.campaign, page });
    const player = await connect(w, w.player);
    player.open(page);
    await player.next("opened");
    const shared = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "party", item: { kind: "secret", id: secret } });
    assert.equal(shared.statusCode, 200, shared.body);
    const added = await player.next("update");
    assert.deepEqual((added.secrets as { add: Array<{ id: string }> }).add.map((x) => x.id), [secret]);
    const hid = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms", item: { kind: "secret", id: secret } });
    assert.equal(hid.statusCode, 200, hid.body);
    const removed = await player.next("update");
    assert.deepEqual((removed.secrets as { remove: string[] }).remove, [secret]);
    const hidePage = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms" });
    assert.equal(hidePage.statusCode, 200, hidePage.body);
    assert.deepEqual(await player.next("closed"), { t: "closed", page, o: 1, why: "gone" });
    player.ws.close();
  });

  test("a change of role sends the mode with the page's facts as its viewer now reads them, and the revision for a writer, on a page with no secret", async () => {
    const w = await world();
    const hidden = await insertPage(owner, { campaign: w.campaign, audience: "dms", title: "Hidden" });
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at, source_secret, label)
       values ($1, $2, $3, 'body', $4, '', 0, 0, null, null, 'A label')`,
      [page, randomUUID(), w.campaign, hidden],
    );
    /** The page's facts and revision as the Player's HTTP read gives them now. */
    const asHttp = async () => {
      const res = await call(w, w.player, "GET", `/pages/${page}`);
      assert.equal(res.statusCode, 200, res.body);
      const p = (res.json() as { page: { links: unknown; images: unknown; labels?: unknown; bodyRev?: number } }).page;
      return { facts: { links: p.links, images: p.images, ...(p.labels === undefined ? {} : { labels: p.labels }) }, rev: p.bodyRev };
    };
    const player = await connect(w, w.player);
    player.open(page);
    const opened = await player.next("opened");
    const reader = await asHttp();
    assert.deepEqual(opened.facts, reader.facts);
    assert.equal(reader.facts.labels, undefined);
    const promoted = await call(w, w.dm, "POST", `/members/${w.player.account}/role`, { role: "dm" });
    assert.equal(promoted.statusCode, 200, promoted.body);
    const edit = await player.next("mode");
    const writer = await asHttp();
    assert.equal(edit.mode, "edit");
    assert.deepEqual(edit.facts, writer.facts);
    assert.notDeepEqual(writer.facts, reader.facts, "a writer reads the link to the DMs' page and the labels");
    assert.equal(typeof writer.rev, "number");
    assert.equal(edit.rev, writer.rev);
    const demoted = await call(w, w.dm, "POST", `/members/${w.player.account}/role`, { role: "player" });
    assert.equal(demoted.statusCode, 200, demoted.body);
    const read = await player.next("mode");
    assert.equal(read.mode, "read");
    assert.equal(read.why, "role");
    assert.deepEqual(read.facts, (await asHttp()).facts);
    assert.deepEqual(read.facts, reader.facts);
    assert.equal(read.rev, undefined);
    player.ws.close();
  });

  test("a trash turns the DM's page read with trashed and a restore gives edit back, and an archive does so for the campaign, each mode's facts and revision as the DM's HTTP read gives them", async () => {
    const w = await world();
    const target = await insertPage(owner, { campaign: w.campaign, audience: "party", title: "Target" });
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at, source_secret, label)
       values ($1, $2, $3, 'body', $4, '', 0, 0, null, null, 'A label')`,
      [page, randomUUID(), w.campaign, target],
    );
    /** The page's facts and revision as the DM's HTTP read gives them now, a `null` revision read as none, as a `mode` leaves it out. */
    const asHttp = async () => {
      const res = await call(w, w.dm, "GET", `/pages/${page}`);
      assert.equal(res.statusCode, 200, res.body);
      const p = (res.json() as { page: { links: unknown; images: unknown; labels?: unknown; bodyRev?: number | null } }).page;
      return { facts: { links: p.links, images: p.images, ...(p.labels === undefined ? {} : { labels: p.labels }) }, rev: p.bodyRev ?? undefined };
    };
    const asMode = (m: Record<string, unknown>) => ({ facts: m.facts, rev: m.rev });
    const dm = await connect(w, w.dm);
    const player = await connect(w, w.player);
    dm.open(page);
    const opened = await dm.next("opened");
    assert.deepEqual(asMode(opened), await asHttp());
    player.open(page);
    await player.next("opened");
    assert.equal((await call(w, w.dm, "DELETE", `/pages/${page}`)).statusCode, 204);
    const trashed = await dm.next("mode");
    assert.equal(trashed.mode, "read");
    assert.equal(trashed.why, "trashed");
    // A trashed page's writer still reads its revision and the stored labels, to restore it from.
    assert.deepEqual(asMode(trashed), await asHttp());
    assert.equal(typeof trashed.rev, "number");
    assert.ok((trashed.facts as LiveFacts).labels !== undefined, "a trashed page's writer reads the labels");
    assert.deepEqual(await player.next("closed"), { t: "closed", page, o: 1, why: "gone" });
    assert.equal((await call(w, w.dm, "POST", `/pages/${page}/restore`)).statusCode, 200);
    const restored = await dm.next("mode");
    assert.equal(restored.mode, "edit");
    assert.deepEqual(asMode(restored), await asHttp());
    assert.deepEqual(asMode(restored), asMode(opened));
    assert.equal((await call(w, w.dm, "POST", "/archive")).statusCode, 200);
    const archived = await dm.next("mode");
    assert.equal(archived.why, "archived");
    // An archived campaign's pages are read by all alike: no revision, no labels.
    assert.deepEqual(asMode(archived), await asHttp());
    assert.equal(archived.rev, undefined);
    assert.equal((archived.facts as LiveFacts).labels, undefined);
    assert.equal((await call(w, w.dm, "POST", "/reopen")).statusCode, 200);
    const reopened = await dm.next("mode");
    assert.equal(reopened.mode, "edit");
    assert.deepEqual(asMode(reopened), asMode(opened));
    dm.ws.close();
    player.ws.close();
  });

  test("a removal closes the member's socket 4001, a Viewer's refused call takes no hold, and the 60-second check closes a session ended elsewhere", async () => {
    const w = await world();
    const viewer = await connect(w, w.viewer);
    const refused = await call(w, w.viewer, "POST", "/archive");
    assert.equal(refused.statusCode, 403);
    const player = await connect(w, w.player);
    const removed = await call(w, w.dm, "DELETE", `/members/${w.player.account}`, { endSharedInvites: false });
    assert.equal(removed.statusCode, 204, removed.body);
    assert.equal((await player.closed).code, CLOSE.ended);
    // Another process ends the session: no hook here hears it, and the check closes the socket.
    await owner.query("delete from auth_sessions where id = $1", [w.viewer.id]);
    await liveOf(app).rechecks.checkNow(w.campaign);
    assert.equal((await viewer.closed).code, CLOSE.ended);
    const again = await insertSession(owner, w.viewer.account);
    assert.ok(again.id);
  });
});

/** Whether `p` settles within `ms`. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([p.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))]);
}

/** The types of the messages a socket received about `page`, in order. */
function about(s: TestSocket, page: string): string[] {
  return s.messages.filter((m) => m.page === page).map((m) => `${String(m.t)}${m.t === "closed" ? ` ${String(m.why)}` : ""}`);
}

describe("a first load", () => {
  test("that built a secret only the DMs read reads no other viewer, so a read that would have failed sends a Player holding the page nothing (ROOMS-OPUS-23, ROOMS-FABLE-16)", async () => {
    const w = await world();
    const line = (words: string) => ({ type: "paragraph", content: [{ type: "text", text: words }] });
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party", body: { type: "doc", content: [line("Harbor lights")] } });
    const hidden = await insertSecret(owner, { campaign: w.campaign, page, at: 1, body: { type: "doc", content: [line("The keeper drinks")] } });
    // A DM's open builds and stores every document, and the room goes, so the body keeps its state and its history.
    const builder = await connect(w, w.dm);
    builder.open(page);
    await builder.next("opened");
    builder.ws.close();
    await until("the builder gone", () => liveOf(app).sockets.size === 0);
    liveOf(app).rooms.unload(w.campaign, page, "unknown");
    const player = await connect(w, w.player);
    player.open(page);
    assert.notEqual(((await player.next("opened")).body as { state: string | null }).state, null, "the Player holds the body's state");
    // A save of the hidden secret alone while the Player holds the page, which leaves that secret no state.
    const read = await call(w, w.dm, "GET", `/pages/${page}`);
    const doc = { type: "doc", content: [line("Harbor lights"), { type: "secret", attrs: { id: hidden }, content: [line("The keeper drinks less")] }] };
    const saved = await call(w, w.dm, "POST", `/pages/${page}/body`, { baseRev: read.json<{ page: { bodyRev: number } }>().page.bodyRev, saveId: randomUUID(), doc, newLinks: {}, deleted: [] });
    assert.equal(saved.statusCode, 200, saved.body);
    player.send({ t: "ping" });
    await player.next("pong");
    const seen = player.messages.length;
    // A DM's open: its own access read, then a load that builds the hidden secret alone. A second read would fail.
    const dm = await connect(w, w.dm);
    failNextRead(1);
    const reads = accessReads;
    dm.open(page);
    const taken = await dm.next("opened");
    assert.notEqual((taken.secrets as Array<{ id: string; state: string | null }>).find((x) => x.id === hidden)?.state, null, "the load built the hidden secret");
    assert.equal(accessReads - reads, 1, "the DM's own read alone, no other viewer's");
    player.send({ t: "ping" });
    await player.next("pong");
    assert.deepEqual(player.messages.slice(seen).filter((m) => m.page === page), [], "the Player hears nothing");
  });
});

describe("an open and the 60-second check against a write's hold", () => {
  type Race = { name: string; write: (w: World, page: string, secret: string) => Promise<{ statusCode: number }>; after: (s: TestSocket, page: string, secret: string) => Promise<void> };
  const gone = async (s: TestSocket, page: string) => {
    assert.deepEqual(await s.next("closed"), { t: "closed", page, o: 1, why: "gone" });
  };
  const ended = async (s: TestSocket) => {
    assert.equal((await s.closed).code, CLOSE.ended);
  };
  const races: Race[] = [
    { name: "the page hidden", write: (w, page) => call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms" }), after: gone },
    {
      name: "a secret hidden",
      write: (w, page, secret) => call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms", item: { kind: "secret", id: secret } }),
      after: async (s, _page, secret) => assert.deepEqual((await s.next("update")).secrets, { remove: [secret], order: [] }),
    },
    { name: "a trash", write: (w, page) => call(w, w.dm, "DELETE", `/pages/${page}`), after: gone },
    { name: "a role change to Viewer", write: (w) => call(w, w.dm, "POST", `/members/${w.player.account}/role`, { role: "viewer" }), after: async () => undefined },
    { name: "a removal", write: (w) => call(w, w.dm, "DELETE", `/members/${w.player.account}`, { endSharedInvites: false }), after: ended },
    { name: "a leave", write: (w) => call(w, w.player, "POST", "/leave", {}), after: ended },
    { name: "an archive", write: (w) => call(w, w.dm, "POST", "/archive"), after: async () => undefined },
  ];

  for (const race of races) {
    test(`${race.name} waits for an open paused between its read and its join, then reaches the socket`, async () => {
      const w = await world();
      const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
      const secret = await insertSecret(owner, { campaign: w.campaign, page, audience: "party" });
      const player = await connect(w, w.player);
      const held = holdNextRead();
      player.open(page);
      await held.reached;
      const writing = race.write(w, page, secret);
      assert.equal(await settlesWithin(writing, 300), false, "the write waits for the open to join");
      held.open();
      const res = await writing;
      assert.ok(res.statusCode < 300, `${race.name}: ${res.statusCode}`);
      assert.equal(about(player, page)[0], "opened");
      await race.after(player, page, secret);
      player.ws.close();
    });

    test(`${race.name} waits for the 60-second check paused between its read and its apply, then reaches the socket`, async () => {
      const w = await world();
      const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
      const secret = await insertSecret(owner, { campaign: w.campaign, page, audience: "party" });
      const player = await connect(w, w.player);
      player.open(page);
      await player.next("opened");
      const held = holdNextRead();
      const checking = liveOf(app).rechecks.checkNow(w.campaign);
      await held.reached;
      const writing = race.write(w, page, secret);
      assert.equal(await settlesWithin(writing, 300), false, "the write waits for the check to apply");
      held.open();
      await checking;
      const res = await writing;
      assert.ok(res.statusCode < 300, `${race.name}: ${res.statusCode}`);
      await race.after(player, page, secret);
      player.ws.close();
    });
  }

  test("a reveal followed at once by a hide leaves the socket without the secret", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const secret = await insertSecret(owner, { campaign: w.campaign, page });
    const player = await connect(w, w.player);
    player.open(page);
    await player.next("opened");
    const [shown, hidden] = await Promise.all([
      call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "party", item: { kind: "secret", id: secret } }),
      call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms", item: { kind: "secret", id: secret } }),
    ]);
    assert.equal(shown.statusCode, 200, shown.body);
    assert.equal(hidden.statusCode, 200, hidden.body);
    // Whichever committed last decides, and the socket holds the secret only if the reveal did.
    const { rows } = await owner.query<{ audience: string }>("select audience from page_secrets where id = $1", [secret]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    let held = false;
    for (const m of player.messages.filter((x) => x.t === "update")) {
      const secrets = m.secrets as { add?: Array<{ id: string }>; remove?: string[] };
      if (secrets.add?.some((x) => x.id === secret)) held = true;
      if (secrets.remove?.includes(secret)) held = false;
    }
    assert.equal(held, rows[0]?.audience === "party");
    player.ws.close();
  });
});

describe("a COMMIT whose answer was lost", () => {
  test("a hold settles a COMMIT that went before its answer was lost, and its recheck reaches the socket", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const player = await connect(w, w.player);
    player.open(page);
    await player.next("opened");
    const before = log.entries().length;
    loseCommit = "landed";
    const res = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms" });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(await player.next("closed"), { t: "closed", page, o: 1, why: "gone" });
    const settled = log.entries().slice(before).filter((e) => e.msg === "commit settled");
    assert.deepEqual(
      settled.map((e) => [e.campaignId, e.task, e.outcome]),
      [[w.campaign, "hold", "committed"]],
    );
    player.ws.close();
  });

  test("a COMMIT that never went settles aborted, and the page stays open with an open queued behind it answered", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const other = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const player = await connect(w, w.player);
    player.open(page);
    await player.next("opened");
    const before = log.entries().length;
    loseCommit = "unsent";
    const res = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms" });
    assert.equal(res.statusCode, 500);
    player.open(other);
    assert.equal((await player.next("opened")).page, other);
    assert.equal(log.entries().slice(before).find((e) => e.msg === "commit settled")?.outcome, "aborted");
    assert.deepEqual(about(player, page), ["opened"]);
    player.ws.close();
  });

  test("a page hold whose outcome stays unknown closes that page busy, with its retry, on every socket, the DM's too, and nothing else, and the page opens again once the follow reads the write", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const other = await insertPage(owner, { campaign: w.campaign, audience: "party" });
    const dm = await connect(w, w.dm);
    const player = await connect(w, w.player);
    for (const s of [dm, player]) {
      s.open(page);
      await s.next("opened");
    }
    player.open(other);
    await player.next("opened");
    const before = log.entries().length;
    loseCommit = "unsent";
    settleBlind = true;
    const res = await call(w, w.dm, "POST", `/pages/${page}/audience`, { audience: "dms" });
    settleBlind = false;
    assert.equal(res.statusCode, 500);
    for (const s of [dm, player]) assert.deepEqual(await s.next("closed"), { t: "closed", page, o: 1, why: "busy", retry: BUSY_RETRY_S });
    const lines = log.entries().slice(before);
    assert.equal(lines.find((e) => e.msg === "commit settled")?.outcome, "unknown");
    assert.ok(lines.some((e) => e.msg === "pages closed for a commit whose outcome is unknown" && e.pageId === page && e.pages === 2));
    // The sockets stay, with the other page open, and the page opens again from a fresh read once the follow found the
    // write aborted (server/live/holds.itest.ts holds the open meanwhile).
    assert.deepEqual(about(player, other), ["opened"]);
    await until("the follow reads the write final", () => log.entries().slice(before).some((e) => e.msg === "commit settled" && e.late === true));
    dm.open(page);
    assert.equal((await dm.next("opened")).page, page);
    dm.ws.close();
    player.ws.close();
  });
});
