import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runSettings } from "#core/testing/property.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import type pg from "pg";
import { CLOSE } from "#shared/live/limits.ts";
import { closeTwin, buildCase, canariesFor, hiddenChange, hiddenChangeOn, hiddenTwin, IMAGE_CANARY, plant, readsPage, readsSecret, seeded, VIEWERS, VIEWER_LABELS, type Canaries, type Device, type TwinCase, type ViewerName } from "../fixtures/twins.ts";
import { insertSession, openSocket, refusedUpgradeWhole, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { openLiveTwin, type LiveTwin, type TwinClock } from "../fixtures/liveTwins.ts";
import { seedWorld, type SeedPage, type SeedWorld } from "../itesting.ts";
import { MESSAGE_CLASSES } from "./deliver.ts";
import { liveOf } from "./socket.ts";

/**
 * Every page a viewer opens over the socket against twin campaigns
 * (docs/design/m5-coediting.md, section 12's Socket twins and Catalog rows,
 * as milestone 5a's commit 2 builds them). For each viewer of
 * server/fixtures/twins.ts, each DM, each Player, a Viewer, a member who
 * left, no session and a DM's preview of a Player and of the party, one
 * world is seeded into two databases, the second with every row that
 * viewer cannot read changed. The viewer's socket, the same session from
 * the same address on an app over each, opens every page of both worlds
 * four at a time, as itself or as its preview, with pages of another
 * campaign and none, while rows it cannot read change in twin B alone
 * between steps and the 60-second check runs in both. Then the same
 * writes it can see run in both, a secret hidden from it, a page it reads
 * sent to the trash, and a page of its own sent to the trash and back,
 * and a hidden page's narrowing hold in twin B alone, and a Player is
 * removed while connected. Every other step's hidden change is on a page
 * the viewer holds open, where one is left to make. Its stream of
 * messages, the headers of its accepted upgrade and the close it met, or
 * its whole refused upgrade, must be equal in both, and no canary planted
 * in a row it cannot read may reach a message or a header, nor its text
 * or a hidden image's ID a log line.
 * The catalog test then holds that every message type has a class, and
 * that the twins sent each type. FC_SEED picks other worlds and orders,
 * and FC_RUNS runs that many seeds.
 */

const { seed, runs } = runSettings(process.env);
const SEEDS = runs ?? 1;
/** A page ID no campaign holds. */
const MISSING_PAGE = "00000000-0000-4000-8000-000000000000";
/** How long the twins' answers may take on a loaded machine. */
const WAIT_MS = 20_000;

const clock: TwinClock = { ms: 0 };
let a: LiveTwin;
let b: LiveTwin;
let opened: LiveTwin[] = [];
/** The message types each viewer received, for the catalog test. */
const received = new Map<ViewerName, Set<string>>();

before(async () => {
  const settled = await Promise.allSettled([openLiveTwin(clock), openLiveTwin(clock)]);
  opened = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  [a, b] = opened as [LiveTwin, LiveTwin];
});

after(async () => {
  await Promise.all(opened.map(closeTwin));
});

/** The viewer's device as a session the live fixtures take. */
function sessionOf(device: Device, account: string): TestSession {
  const s = device.session!;
  return { id: s.id, account, token: s.token, cookie: `hoard=${s.token}` };
}

/** Each socket's messages, as both twins sent them, with the step that failed named. */
type Pair = { a: TestSocket; b: TestSocket };

/** A ping answered on both, so each socket holds every message its server sent before. */
async function settle(p: Pair): Promise<void> {
  for (const s of [p.a, p.b]) {
    const pongs = s.messages.filter((m) => m.t === "pong").length;
    s.send({ t: "ping" });
    await until("the pong", () => s.messages.filter((m) => m.t === "pong").length > pongs, WAIT_MS);
  }
}

/** Waits until each socket answered the open numbered `o`. */
async function answered(p: Pair, o: number): Promise<void> {
  for (const s of [p.a, p.b]) await until(`the answer to open ${o}`, () => s.messages.some((m) => (m.t === "opened" || m.t === "closed") && m.o === o), WAIT_MS);
}

/**
 * That no message holds a canary: text and IDs alike, with the reader IDs
 * of the case's campaign. A `closed` names back the page the tab asked
 * for, the one ID it may name, which is taken out first.
 */
function clean(where: string, messages: ReadonlyArray<Record<string, unknown>>, canaries: Canaries, campaign: string): void {
  const maps = [canaries.text, canaries.ids, canaries.readers.get(campaign) ?? new Map<string, string>()];
  for (const msg of messages) {
    const all = JSON.stringify(msg);
    const seen = msg.t === "closed" && typeof msg.page === "string" ? all.replaceAll(msg.page, "") : all;
    for (const map of maps) for (const [canary, what] of map) assert.ok(!seen.includes(canary), `${where}: a ${String(msg.t)} holds ${what} (${canary})`);
  }
}

/** Headers as both twins must send them alike: all but `Date` and what the handshake derives from the client's random key. */
function comparable(headers: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { date: _date, "sec-websocket-accept": _accept, ...rest } = headers;
  return rest;
}

/** That no header or refusal holds a canary, as `clean()` holds a message. */
function cleanText(where: string, text: string, canaries: Canaries, campaign: string): void {
  for (const map of [canaries.text, canaries.ids, canaries.readers.get(campaign) ?? new Map<string, string>()]) {
    for (const [canary, what] of map) assert.ok(!text.includes(canary), `${where} holds ${what} (${canary})`);
  }
}

/** The owner's pool, counting the rows its writes touched, so a hidden change that wrote nothing counts for nothing. */
function counting(pool: pg.Pool): { pool: pg.Pool; rows: () => number } {
  let rows = 0;
  const counted = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop !== "query") return Reflect.get(target, prop, receiver);
      return async (...args: unknown[]) => {
        const res = (await (target.query as (...a: unknown[]) => Promise<pg.QueryResult>).apply(target, args)) as pg.QueryResult;
        if (typeof args[0] === "string" && /^\s*(insert|update|delete)\b/i.test(args[0])) rows += res.rowCount ?? 0;
        return res;
      };
    },
  });
  return { pool: counted, rows: () => rows };
}

/** A route called the same way on a twin, as `device` signed in as `session`. */
async function call(t: LiveTwin, session: TestSession, ip: string, method: "POST" | "DELETE", path: string, body?: unknown): Promise<number> {
  const res = await t.app.inject({
    method,
    url: path,
    remoteAddress: ip,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "sec-fetch-site": "same-origin", cookie: session.cookie, [PAGE_SESSION_HEADER]: session.id },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  return res.statusCode;
}

/** The pages the steps open, each once, in an order the seed picks: both worlds' pages of the campaign, one of the other campaign, and one no campaign holds. */
function pagesToOpen(c: TwinCase, twin: SeedWorld, rand: () => number): string[] {
  const ids = [...new Set([...c.world.pages, ...twin.pages].filter((p) => p.campaign === c.campaign).map((p) => p.id))];
  const other = c.world.pages.find((p) => p.campaign === c.other);
  const all = [...ids, ...(other ? [other.id] : []), MISSING_PAGE];
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all;
}

/** What the viewer's own writes may send to the trash and back: a page it writes, as a DM a DM page and as a Player its own, outside the trash. */
function ownPage(c: TwinCase): SeedPage | undefined {
  const account = c.viewer.account;
  if (account === null || c.viewer.reads.preview !== undefined) return undefined;
  const role = c.world.members.find((m) => m.campaign === c.campaign && m.account === account)?.role;
  if (role !== "dm" && role !== "player") return undefined;
  return c.world.pages.find((p) => p.campaign === c.campaign && p.trashedAt === null && (role === "dm" ? p.owner === null && p.audience === "dms" : p.owner === account));
}

describe("the socket answers alike in twins apart only in rows the viewer cannot read", () => {
  for (let run = 0; run < SEEDS; run++) {
    for (const [i, name] of VIEWERS.entries()) {
      test(`${VIEWER_LABELS[name]}${SEEDS > 1 ? `, seed ${seed + run}` : ""}`, { timeout: 300_000 }, async () => {
        const rand = seeded(seed + run * VIEWERS.length + i);
        const c = buildCase(name, rand);
        const twin = hiddenTwin(c, rand);
        await Promise.all([seedWorld(a.owner, c.world), seedWorld(b.owner, twin)]);
        const canaries = canariesFor([c.world, twin], c.viewer.reader);
        const device = c.viewer.reads;
        const opts = (t: LiveTwin) => ({
          port: t.port,
          campaign: c.campaign,
          headers: { "cf-connecting-ip": device.ip },
          ...(device.session === null ? {} : { cookie: `hoard=${device.session.token}` }),
        });
        a.log.lines.length = 0;
        b.log.lines.length = 0;
        // No session, or a member who left: both refuse the upgrade alike, its status, headers and body whole.
        if (name === "none" || name === "lee") {
          const [ra, rb] = [await refusedUpgradeWhole(opts(a)), await refusedUpgradeWhole(opts(b))];
          assert.deepEqual({ ...rb, headers: comparable(rb.headers) }, { ...ra, headers: comparable(ra.headers) }, "both refuse the upgrade alike");
          assert.ok(ra.status >= 400, `refused: ${JSON.stringify(ra)}`);
          for (const r of [ra, rb]) cleanText(`${VIEWER_LABELS[name]}: the refused upgrade`, JSON.stringify(r), canaries, c.campaign);
          return;
        }
        const session = sessionOf(device, c.viewer.account!);
        const p: Pair = { a: await openSocket(opts(a)), b: await openSocket(opts(b)) };
        const seen = received.get(name) ?? new Set<string>();
        received.set(name, seen);
        const compare = (where: string) => {
          assert.deepStrictEqual(p.b.messages, p.a.messages, `${VIEWER_LABELS[name]}: the streams are alike ${where}`);
          clean(`${VIEWER_LABELS[name]} ${where}`, p.a.messages, canaries, c.campaign);
          clean(`${VIEWER_LABELS[name]} ${where}`, p.b.messages, canaries, c.campaign);
          for (const msg of p.a.messages) seen.add(String(msg.t));
        };
        try {
          assert.deepEqual(comparable(p.b.upgradeHeaders), comparable(p.a.upgradeHeaders), `${VIEWER_LABELS[name]}: the upgrades' headers are alike`);
          for (const s of [p.a, p.b]) cleanText(`${VIEWER_LABELS[name]}: the upgrade's headers`, JSON.stringify(s.upgradeHeaders), canaries, c.campaign);
          await p.a.hello(session);
          await p.b.hello(session);
          compare("after hello");
          const held: string[] = [];
          const pages = pagesToOpen(c, twin, rand);
          const owner = counting(b.owner);
          let changes = 0;
          let onHeld = 0;
          for (let at = 0; at < pages.length; at += 4) {
            // The socket holds 4 pages, so the last step's go first, and nothing about them may come after.
            for (const page of held.splice(0)) {
              p.a.send({ t: "close", page });
              p.b.send({ t: "close", page });
            }
            for (const page of pages.slice(at, at + 4)) {
              const o = p.a.open(page, device.preview);
              assert.equal(p.b.open(page, device.preview), o);
              await answered(p, o);
              if (p.a.messages.some((m) => m.t === "opened" && m.o === o)) held.push(page);
            }
            // Each step's change is on a page the viewer holds open until one landed there, then every other step's, so
            // the 60-second check reads it again on a subscription, and only a change that wrote a row counts
            // (LIVE-ANSWERS-OPUS-11).
            const before = owner.rows();
            const aimed = onHeld === 0 || (at / 4) % 2 === 0 ? await hiddenChangeOn(c, twin, owner.pool, rand, held, owner.rows) : null;
            if (aimed !== null) onHeld++;
            const change = aimed ?? (await hiddenChange(c, twin, owner.pool, rand));
            if (change !== null) plant(canaries, change);
            if (owner.rows() > before) changes++;
            await Promise.all([liveOf(a.app).rechecks.checkNow(c.campaign), liveOf(b.app).rechecks.checkNow(c.campaign)]);
            await settle(p);
            clock.ms += 5_000;
            compare(`after step ${at / 4}`);
          }
          assert.ok(changes >= 3, `rows the viewer cannot read changed between steps (${changes})`);
          const role = c.world.members.find((m) => m.campaign === c.campaign && m.account === c.viewer.account)?.role;
          const readerOnly = role !== "dm" || device.preview !== undefined;
          if (readerOnly) assert.ok(onHeld > 0, "a row the viewer cannot read changed on a page it held open");
          assert.ok(
            p.a.messages.some((m) => m.t === "opened"),
            "the viewer opened some pages",
          );

          // The writes it can see run alike in both: a secret hidden from it, a page it reads sent to the trash, and its own page to the trash and back.
          for (const page of held.splice(0)) {
            p.a.send({ t: "close", page });
            p.b.send({ t: "close", page });
          }
          const dms = [await insertSession(a.owner, c.accounts.ash), await insertSession(b.owner, c.accounts.ash)] as const;
          const shown = (pg: SeedPage) => pg.campaign === c.campaign && pg.owner === null && pg.trashedAt === null && pg.audience === "party" && readsPage(c.world, c.viewer.reader, pg);
          const secret = readerOnly ? (c.world.secrets ?? []).find((sc) => sc.campaign === c.campaign && sc.audience !== "dms" && readsSecret(c.world, c.viewer.reader, sc) && shown(c.world.pages.find((pg) => pg.id === sc.page)!)) : undefined;
          const hide = readerOnly ? c.world.pages.find((pg) => shown(pg) && pg.id !== secret?.page) : undefined;
          const own = ownPage(c);
          for (const page of [secret?.page, hide?.id, own?.id]) {
            if (page === undefined) continue;
            const o = p.a.open(page, device.preview);
            p.b.open(page, device.preview);
            await answered(p, o);
          }
          const both = async (fn: (t: LiveTwin, side: 0 | 1) => Promise<number>, what: string) => {
            const [sa, sb] = [await fn(a, 0), await fn(b, 1)];
            assert.equal(sb, sa, `${what} answers alike`);
            assert.ok(sa < 300, `${what}: ${sa}`);
          };
          const route = (page: string) => `/api/campaigns/${c.campaign}/pages/${page}`;
          if (secret) await both((t, side) => call(t, dms[side], "10.9.0.1", "POST", `${route(secret.page)}/audience`, { audience: "dms", item: { kind: "secret", id: secret.id } }), "hiding a secret");
          // A trash, since a page's audience can be refused for a secret on it the viewer cannot read, which differs between the twins.
          if (hide) await both((t, side) => call(t, dms[side], "10.9.0.1", "DELETE", route(hide.id)), "a trash of a page it reads");
          if (own) {
            const writer = c.viewer.writes[0]!;
            const mine = sessionOf(writer, c.viewer.account!);
            await both((t) => call(t, mine, writer.ip, "DELETE", route(own.id)), "a trash of the viewer's own page");
            await both((t) => call(t, mine, writer.ip, "POST", `${route(own.id)}/restore`), "its restore");
          }
          // A narrowing hold on a page the viewer cannot read, in twin B alone.
          const hidden = twin.pages.find((pg) => pg.campaign === c.campaign && pg.owner === null && pg.trashedAt === null && !readsPage(twin, c.viewer.reader, pg));
          if (hidden) assert.equal(await call(b, dms[1], "10.9.0.2", "DELETE", route(hidden.id)), 204);
          await settle(p);
          compare("after the writes it can see");
          if (readerOnly && name !== "ashAsParty") assert.ok(secret && hide, "a Player, a Viewer and a preview of a Player meet a secret and a page hidden from them");
          if (role === "dm" && device.preview === undefined) assert.ok(own && hidden === undefined, "a DM sends a page to the trash, and reads every page");
          // Both twins alike could keep what the viewer lost, so each loss must have reached it.
          if (hide) {
            const last = p.a.messages.filter((m) => m.page === hide.id).at(-1);
            assert.deepEqual(last && { t: last.t, why: last.why }, { t: "closed", why: "gone" }, "the page sent to the trash closed gone");
          }
          if (secret) {
            const removed = p.a.messages.some((m) => m.t === "update" && m.page === secret.page && ((m.secrets as { remove?: string[] }).remove ?? []).includes(secret.id));
            assert.ok(removed, "an update took the hidden secret away");
          }
          // A Player removed while connected: both sockets close alike, with nothing sent before.
          if (name === "corin") {
            const sent = [p.a.messages.length, p.b.messages.length];
            await both((t, side) => call(t, dms[side], "10.9.0.1", "DELETE", `/api/campaigns/${c.campaign}/members/${c.viewer.account}`, { endSharedInvites: false }), "the Player's removal");
            const closes = await Promise.all([p.a.closed, p.b.closed]);
            for (const closed of closes) assert.deepEqual(closed, { code: CLOSE.ended, reason: "ended" }, "the removal closes the Player's socket 4001, its reason naming nothing");
            assert.deepEqual([p.a.messages.length, p.b.messages.length], sent, "nothing reaches the removed Player before its close");
          }
        } finally {
          p.a.ws.close();
          p.b.ws.close();
          await Promise.all([p.a.closed, p.b.closed]);
        }
        const logs = `${a.log.text}\n${b.log.text}`;
        for (const [canary, what] of canaries.text) assert.ok(!logs.includes(canary), `${VIEWER_LABELS[name]}: a log line holds ${what} (${canary})`);
        for (const [canary, what] of canaries.ids) if (what === IMAGE_CANARY) assert.ok(!logs.includes(canary), `${VIEWER_LABELS[name]}: a log line holds ${what} (${canary})`);
      });
    }
  }
});

describe("the message catalog", () => {
  test("every server message type has a class, and the socket twins sent each through it", () => {
    const sockets = VIEWERS.filter((v) => v !== "none" && v !== "lee");
    for (const v of sockets) {
      const got = received.get(v);
      assert.ok(got, `${VIEWER_LABELS[v]} reached the socket`);
      for (const t of ["welcome", "pong", "opened", "closed"]) assert.ok(got.has(t), `${VIEWER_LABELS[v]} received ${t}`);
    }
    const all = new Set([...received.values()].flatMap((s) => [...s]));
    for (const t of Object.keys(MESSAGE_CLASSES)) assert.ok(all.has(t), `the twins sent ${t} (${MESSAGE_CLASSES[t as keyof typeof MESSAGE_CLASSES]})`);
    for (const t of all) assert.ok(t in MESSAGE_CLASSES, `${t} has a class`);
    // A Player reads the changes a DM makes, and a writer meets a change of mode.
    for (const v of ["bree", "corin", "vale", "ashAsBree"] as const) assert.ok(received.get(v)?.has("update"), `${VIEWER_LABELS[v]} received update`);
    for (const v of ["ash", "wren", "bree", "corin"] as const) assert.ok(received.get(v)?.has("mode"), `${VIEWER_LABELS[v]} received mode`);
  });
});
