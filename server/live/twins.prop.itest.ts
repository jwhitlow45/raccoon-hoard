import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { runSettings } from "#core/testing/property.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import type pg from "pg";
import * as Y from "yjs";
import { CLOSE } from "#shared/live/limits.ts";
import { closeTwin, buildCase, canariesFor, hiddenChange, hiddenChangeOn, hiddenTwin, IMAGE_CANARY, plant, readsPage, readsSecret, seeded, VIEWERS, VIEWER_LABELS, type Canaries, type Device, type TwinCase, type ViewerName } from "../fixtures/twins.ts";
import { insertSession, openSocket, refusedUpgradeWhole, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { openLiveTwin, type LiveTwin, type TwinClock } from "../fixtures/liveTwins.ts";
import { bytesHold, clientsOf, comparableStream, haveOf } from "../fixtures/liveStates.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { insertPage, insertSecret, seedWorld, type SeedPage, type SeedWorld } from "../itesting.ts";
import { BODY_FRAGMENT, buildAnchors } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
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
 * between steps and the 60-second check runs in both. A DM's socket holds
 * one page the viewer reads open from before the steps, so its room is
 * loaded throughout, and each step opens one page the viewer held again
 * with `have`, each twin's socket naming what it holds. Then the same
 * writes it can see run in both, a secret hidden from it, a page it reads
 * sent to the trash, and a page of its own sent to the trash and back,
 * whose room then stores an edit, is refused for a budget full in both
 * and stores it on the retry, with a DM's saves of a page it holds
 * before the hide: a hidden secret
 * that mentions pages put in before a shared one and moved past it, to
 * between two secrets the viewer reads, in twin B alone, the shared one's
 * text changed alone in both and then the hidden one's in twin B alone,
 * a DM's letter in the hidden one beside a body part that holds nothing,
 * in twin B alone, the shared one moved in both, a block put in before it and deleted in
 * both, a name hidden that only the hidden secret mentions, and an alias
 * set with no room held, then a hidden secret saved alone in twin B and
 * another deleted in twin B alone,
 * and a hidden page's narrowing hold in twin B alone, and a Player is
 * removed while connected. Before those writes, a party page whose body
 * state was stored as 4c stored it and a copy Duplicate made, each holding
 * a secret only the DMs read in twin B alone, open alike in both for a
 * viewer that cannot read it (ROOMS-FABLE-11). Every other step's hidden change is on a page
 * the viewer holds open, where one is left to make. Its stream of
 * messages, the headers of its accepted upgrade and the close it met, or
 * its whole refused upgrade, must be equal in both, each state by its
 * structs and each message by its size, and no canary planted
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
 * of the case's campaign, in its JSON and in the bytes of each state,
 * state vector and anchor it carries, which hold any text Yjs kept. A
 * `closed` names back the page the tab asked for, the one ID it may name,
 * which is taken out first.
 */
function clean(where: string, messages: ReadonlyArray<Record<string, unknown>>, canaries: Canaries, campaign: string): void {
  const maps = [canaries.text, canaries.ids, canaries.readers.get(campaign) ?? new Map<string, string>()];
  for (const msg of messages) {
    const all = JSON.stringify(msg);
    const seen = msg.t === "closed" && typeof msg.page === "string" ? all.replaceAll(msg.page, "") : all;
    for (const map of maps) {
      for (const [canary, what] of map) {
        assert.ok(!seen.includes(canary), `${where}: a ${String(msg.t)} holds ${what} (${canary})`);
        assert.ok(!bytesHold(msg, canary), `${where}: the bytes of a ${String(msg.t)} hold ${what} (${canary})`);
      }
    }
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

type Block = { type: string; attrs?: { id?: string } };

/** A DM's read of a page as one document, every secret spliced back, with the revision a save names. */
async function dmDocument(t: LiveTwin, session: TestSession, ip: string, campaign: string, page: string): Promise<{ content: Block[]; rev: number }> {
  const res = await t.app.inject({
    method: "GET",
    url: `/api/campaigns/${campaign}/pages/${page}`,
    remoteAddress: ip,
    headers: { "sec-fetch-site": "same-origin", cookie: session.cookie, [PAGE_SESSION_HEADER]: session.id },
  });
  assert.equal(res.statusCode, 200, res.body);
  const read = res.json<{ page: Page }>().page;
  return { content: spliceDocument(read.body, read.secrets).content as Block[], rev: read.bodyRev! };
}

const isSecret = (block: Block, id: string) => block.type === "secret" && block.attrs?.id === id;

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
/** The client the viewer's tab writes as, the same in both twins, which no build draws. */
const TAB_CLIENT = 7_001;

/** The client a DM's tab writes as in a secret hidden from the viewer, which no message to the viewer may hold. */
const DM_CLIENT = 7_002;

/** The first text of a document's tree, the one a tab's letter goes in. */
function firstText(node: Y.XmlFragment | Y.XmlElement): Y.XmlText | null {
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) return child;
    const inner = child instanceof Y.XmlElement ? firstText(child) : null;
    if (inner !== null) return inner;
  }
  return null;
}

/**
 * The viewer's tab of its own page on a twin's socket, its body as the open `o` gave it: each edit types at the end of
 * the body's first text, within its line, so the room takes it without storing it first, as the room's own clients
 * never write it.
 */
function ownTab(s: TestSocket, page: string, o: number): { typed: (n: number, history?: string) => Record<string, unknown> } {
  const opened = s.messages.find((m) => m.t === "opened" && m.o === o) as unknown as { m: number; body: { history: string; state: string } };
  const ydoc = new Y.Doc({ gc: true });
  ydoc.clientID = TAB_CLIENT;
  Y.applyUpdate(ydoc, Buffer.from(opened.body.state, "base64"));
  return {
    typed(n, history = opened.body.history) {
      const text = firstText(ydoc.getXmlFragment(BODY_FRAGMENT));
      assert.ok(text, "the viewer's own page holds a line to type in");
      const sv = Y.encodeStateVector(ydoc);
      text.insert(text.length, ` Tide ${n}`);
      const update = Buffer.from(Y.encodeStateAsUpdate(ydoc, sv)).toString("base64");
      const seen = Math.max(0, ...s.messages.filter((m) => m.t === "update" && m.page === page).map((m) => Number(m.no)));
      return { t: "edit", page, n, m: opened.m, seen, typed: true, parts: [{ doc: "body", history, update }] };
    },
  };
}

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
        /** A DM's sockets, one a twin, whose open of a page the viewer holds builds its documents. */
        const builders: TestSocket[] = [];
        const seen = received.get(name) ?? new Set<string>();
        received.set(name, seen);
        const compare = (where: string) => {
          // Each build draws its client and history at random, so those compare by the order they first appear.
          assert.deepStrictEqual(comparableStream(p.b.messages), comparableStream(p.a.messages), `${VIEWER_LABELS[name]}: the streams are alike ${where}`);
          clean(`${VIEWER_LABELS[name]} ${where}`, p.a.messages, canaries, c.campaign);
          clean(`${VIEWER_LABELS[name]} ${where}`, p.b.messages, canaries, c.campaign);
          // Every client the viewer meets is one a build drew, never a number from data, as a stored state with no history
          // built as the fixed client 1 would carry (ROOMS-FABLE-11).
          for (const [s, t] of [[p.a, a], [p.b, b]] as const) for (const m of s.messages) for (const n of clientsOf(m)) assert.ok(t.drawn.has(n) || n === TAB_CLIENT, `${VIEWER_LABELS[name]} ${where}: a ${String(m.t)} holds client ${n}, which no build drew`);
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
          const dms = [await insertSession(a.owner, c.accounts.ash), await insertSession(b.owner, c.accounts.ash)] as const;
          // The pages the writes it can see use after the steps: a secret hidden from it, a page it reads sent to the
          // trash, and its own page to the trash and back.
          const role = c.world.members.find((m) => m.campaign === c.campaign && m.account === c.viewer.account)?.role;
          const readerOnly = role !== "dm" || device.preview !== undefined;
          const shown = (pg: SeedPage) => pg.campaign === c.campaign && pg.owner === null && pg.trashedAt === null && pg.audience === "party" && readsPage(c.world, c.viewer.reader, pg);
          const secret = readerOnly ? (c.world.secrets ?? []).find((sc) => sc.campaign === c.campaign && sc.audience !== "dms" && readsSecret(c.world, c.viewer.reader, sc) && shown(c.world.pages.find((pg) => pg.id === sc.page)!)) : undefined;
          const hide = readerOnly ? c.world.pages.find((pg) => shown(pg) && pg.id !== secret?.page) : undefined;
          const own = ownPage(c);
          // A DM holds a page the viewer reads open from before the steps, another than those, so its room is loaded
          // throughout, and the steps' hidden changes and rechecks meet it (ROOMS-FABLE-6).
          const later = new Set([secret?.page, hide?.id, own?.id]);
          const early = c.world.pages.find((pg) => pg.campaign === c.campaign && pg.owner === null && pg.trashedAt === null && !later.has(pg.id) && readsPage(c.world, c.viewer.reader, pg) && twin.pages.some((t) => t.id === pg.id && t.trashedAt === null));
          const earlyBuilders: TestSocket[] = [];
          if (early) {
            for (const [side, t] of [a, b].entries()) {
              const s = await openSocket({ port: t.port, campaign: c.campaign, headers: { "cf-connecting-ip": "10.9.0.4" }, cookie: dms[side]!.cookie });
              earlyBuilders.push(s);
              builders.push(s);
              await s.hello(dms[side]!);
              const o = s.open(early.id);
              await until("the DM's early open", () => s.messages.some((m) => m.t === "opened" && m.o === o), WAIT_MS);
            }
          }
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
            // One page held opens again with `have`, each twin's socket naming what it holds of it.
            const again = held.at(0);
            if (again !== undefined) {
              for (const s of [p.a, p.b]) s.send({ t: "close", page: again });
              const o = p.a.open(again, device.preview, Object.fromEntries(haveOf(p.a.messages, again)));
              assert.equal(p.b.open(again, device.preview, Object.fromEntries(haveOf(p.b.messages, again))), o);
              await answered(p, o);
              if (!p.a.messages.some((m) => m.t === "opened" && m.o === o)) held.shift();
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
          // The early room goes, so a DM's open below builds the page it may name.
          for (const s of earlyBuilders) s.send({ t: "close", page: early!.id });
          for (const s of earlyBuilders) {
            const pongs = s.messages.filter((m) => m.t === "pong").length;
            s.send({ t: "ping" });
            await until("the early builder's close", () => s.messages.filter((m) => m.t === "pong").length > pongs, WAIT_MS);
          }
          if (early) for (const t of [a, b]) liveOf(t.app).rooms.unload(c.campaign, early.id, "unknown");

          // A party page whose body state was stored as the fixed client 1 with no history, as 4c's saves stored it for a
          // page that holds a secret, and a copy Duplicate made: each holds a secret only the DMs read in twin B alone, so
          // the case is for a viewer that cannot read it. A DM's open builds each, and the viewer's open of each, on a
          // socket of its own, is alike in both twins but for the page's ID (ROOMS-FABLE-11). The pages go afterward,
          // so no viewer after this one meets them.
          if (readerOnly) {
            const words = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Harbor lights over the water" }] }] };
            const hiddenWords = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `Krakenmoot${randomUUID().slice(0, 8)}` }] }] };
            const opens: Array<Array<Record<string, unknown>>> = [];
            const made: Array<[LiveTwin, string[]]> = [];
            try {
              for (const [side, t] of [a, b].entries()) {
                const planted = await insertPage(t.owner, { campaign: c.campaign, audience: "party", body: words });
                const source = await insertPage(t.owner, { campaign: c.campaign, audience: "party", body: words });
                made.push([t, [planted, source]]);
                if (side === 1) {
                  const hidden = await insertSecret(t.owner, { campaign: c.campaign, page: planted, audience: "dms", at: 1, body: hiddenWords });
                  const built = buildAnchors(words as BodyJson, [{ id: hidden, at: 1 }]);
                  await t.owner.query("update pages set body_ydoc = $2, ydoc_structs = $3 where id = $1", [planted, Buffer.from(built.state), structCount(built.state)]);
                  await t.owner.query("update page_secrets set anchor = $2 where id = $1", [hidden, Buffer.from(built.anchors.get(hidden)!)]);
                  await insertSecret(t.owner, { campaign: c.campaign, page: source, audience: "dms", at: 1, body: hiddenWords });
                }
                // Twin B's DMs are past their cap of pages and their budget, rows no reader reads, so its Duplicate would
                // be refused there alone. Both twins lift the DMs' caps for the Duplicate alone.
                const caps = { pages: t.config.PAGES_PER_CAMPAIGN, bytes: t.config.PAGE_BYTES_DMS };
                t.config.PAGES_PER_CAMPAIGN = 100_000;
                t.config.PAGE_BYTES_DMS = 2 ** 40;
                let copy: string;
                try {
                  const res = await t.app.inject({
                    method: "POST",
                    url: `/api/campaigns/${c.campaign}/pages/${source}/duplicate`,
                    remoteAddress: "10.9.0.1",
                    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: dms[side]!.cookie, [PAGE_SESSION_HEADER]: dms[side]!.id },
                    payload: "{}",
                  });
                  assert.equal(res.statusCode, 201, `a DM's duplicate: ${res.body}`);
                  copy = res.json<{ page: { id: string } }>().page.id;
                  made.at(-1)![1].push(copy);
                  const shared = await call(t, dms[side]!, "10.9.0.1", "POST", `/api/campaigns/${c.campaign}/pages/${copy}/audience`, { audience: "party" });
                  assert.ok(shared < 300, `the copy shared: ${shared}`);
                } finally {
                  t.config.PAGES_PER_CAMPAIGN = caps.pages;
                  t.config.PAGE_BYTES_DMS = caps.bytes;
                }
                const dmSocket = await openSocket({ port: t.port, campaign: c.campaign, headers: { "cf-connecting-ip": "10.9.0.5" }, cookie: dms[side]!.cookie });
                builders.push(dmSocket);
                await dmSocket.hello(dms[side]!);
                const viewer = await openSocket(opts(t));
                builders.push(viewer);
                await viewer.hello(session);
                const got: Array<Record<string, unknown>> = [];
                for (const page of [planted, copy]) {
                  const built = dmSocket.open(page);
                  await until("the DM's open", () => dmSocket.messages.some((m) => m.t === "opened" && m.o === built), WAIT_MS);
                  const o = viewer.open(page, device.preview);
                  await until("the viewer's open", () => viewer.messages.some((m) => (m.t === "opened" || m.t === "closed") && m.o === o), WAIT_MS);
                  got.push(viewer.messages.find((m) => (m.t === "opened" || m.t === "closed") && m.o === o)!);
                  dmSocket.send({ t: "close", page });
                  viewer.send({ t: "close", page });
                }
                for (const m of got) for (const n of clientsOf(m)) assert.ok(t.drawn.has(n), `${VIEWER_LABELS[name]}: a ${String(m.t)} of a page 4c or Duplicate stored holds client ${n}, which no build drew`);
                clean(`${VIEWER_LABELS[name]}: a page 4c or Duplicate stored`, got, canaries, c.campaign);
                assert.ok(!JSON.stringify(got).includes(hiddenWords.content[0]!.content[0]!.text), "the hidden secret's words");
                opens.push(got.map((m) => ({ ...m, page: "the page" })));
              }
              assert.deepStrictEqual(comparableStream(opens[1]!), comparableStream(opens[0]!), `${VIEWER_LABELS[name]}: a page 4c stored and a copy Duplicate made are alike`);
            } finally {
              for (const [t, pages] of made) {
                for (const page of pages) liveOf(t.app).rooms.unload(c.campaign, page, "unknown");
                await t.owner.query("delete from pages where id = any($1::uuid[])", [pages]);
              }
            }
          }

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
          // A DM's open of the page builds its documents, which no writer opened yet, and the viewer holding them takes
          // each it reads by `reset`, with the anchors the build moved (Appendix J).
          if (secret) {
            /** Each twin's DM socket holding the page in edit mode. */
            const dmSockets: TestSocket[] = [];
            for (const [side, t] of [a, b].entries()) {
              const s = await openSocket({ port: t.port, campaign: c.campaign, headers: { "cf-connecting-ip": "10.9.0.3" }, cookie: dms[side]!.cookie });
              builders.push(s);
              dmSockets.push(s);
              await s.hello(dms[side]!);
              const o = s.open(secret.page);
              await until("the DM's open", () => s.messages.some((m) => m.t === "opened" && m.o === o), WAIT_MS);
            }
            await settle(p);
            assert.ok(
              p.a.messages.some((m) => m.t === "reset" && m.page === secret.page && m.doc === "body"),
              "the viewer took the body a DM's open built",
            );
            const saved = async (t: LiveTwin, side: number, rev: number, content: Block[], newLinks: Record<string, string> = {}) => {
              const res = await t.app.inject({
                method: "POST",
                url: `${route(secret.page)}/body`,
                remoteAddress: "10.9.0.1",
                headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: dms[side]!.cookie, [PAGE_SESSION_HEADER]: dms[side]!.id },
                payload: JSON.stringify({ baseRev: rev, saveId: randomUUID(), doc: { type: "doc", content }, newLinks }),
              });
              assert.equal(res.statusCode, 200, `a DM's save: ${res.body}`);
              return res.statusCode;
            };
            const onPage = (s: TestSocket, from: number) => s.messages.slice(from).filter((m) => m.page === secret.page);

            // Twin B's DMs are past their budget, a row no reader reads, so a save that grows a page would be refused
            // there alone. The row takes twin A's for these saves and gets the difference back after them.
            const budget = async (t: LiveTwin) => BigInt((await t.owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [c.campaign])).rows[0]!.bytes);
            const over = (await budget(b)) - (await budget(a));
            const moveBudget = (by: bigint) => b.owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [c.campaign, by.toString()]);
            await moveBudget(-over);
            try {
              // The fixtures write adjacent text as separate nodes, and a save stores the JSON as the editor's schema
              // joins it, so a DM's first save in each twin changes every document holding such text, alike in both.
              // Each save after it leaves equal what it does not change.
              for (const [side, t] of [a, b].entries()) {
                const joined = await dmDocument(t, dms[side]!, "10.9.0.1", c.campaign, secret.page);
                await saved(t, side, joined.rev, joined.content);
              }
              await settle(p);
              compare("after a DM's first save of the page");

              // In twin B alone, a secret only the DMs read put in before the shared one at its index, then moved past
              // it, between two secrets the viewer reads at that index: the shared one keeps its index and anchor, and
              // the viewer's order stays, so nothing about the page reaches the viewer (DOCSTORE-SOL-04). It mentions
              // a page the body mentions too and one only it does, whose names are hidden below.
              const named = c.world.links.find((l) => l.source === secret.page && l.part === "body" && l.secret === undefined && l.detachedAt === null && l.target !== null && shown(c.world.pages.find((pg) => pg.id === l.target)!));
              assert.ok(named, "the page names a page the viewer reads");
              const mentioned = new Set(c.world.links.filter((l) => l.source === secret.page).map((l) => l.target));
              const lone = c.world.pages.find((pg) => shown(pg) && pg.id !== secret.page && pg.id !== hide?.id && !mentioned.has(pg.id));
              const readable = new Set((c.world.secrets ?? []).filter((sc) => readsSecret(c.world, c.viewer.reader, sc)).map((sc) => sc.id));
              const handles = { named: randomUUID(), lone: randomUUID() };
              const mention = (handle: string) => ({ type: "pageMention", attrs: { link: handle, text: "Someone" } });
              const passerWords = (words: string) => [{ type: "paragraph", content: [{ type: "text", text: words }, mention(handles.named), ...(lone ? [{ type: "text", text: " and " }, mention(handles.lone)] : [])] }];
              let passer: Block = { type: "secret", attrs: { id: randomUUID() }, content: passerWords("Put in, naming ") } as Block;
              const putAt = (content: Block[], moving: Block, after: boolean) => {
                const rest = content.filter((x) => !isSecret(x, moving.attrs!.id!));
                rest.splice(rest.findIndex((x) => isSecret(x, secret.id)) + (after ? 1 : 0), 0, moving);
                return rest;
              };
              const quiet = p.b.messages.length;
              const first = await dmDocument(b, dms[1]!, "10.9.0.1", c.campaign, secret.page);
              await saved(b, 1, first.rev, putAt(first.content, passer, false), { [handles.named]: named.target!, ...(lone ? { [handles.lone]: lone.id } : {}) });
              const second = await dmDocument(b, dms[1]!, "10.9.0.1", c.campaign, secret.page);
              passer = second.content.find((x) => isSecret(x, passer.attrs!.id!))!;
              const past = putAt(second.content, passer, true);
              const after = past.slice(past.indexOf(passer) + 1);
              const sameIndex = after.slice(0, after.some((x) => x.type !== "secret") ? after.findIndex((x) => x.type !== "secret") : after.length);
              assert.ok(sameIndex.some((x) => readable.has(x.attrs?.id ?? "")), "the hidden secret lands between two secrets the viewer reads at one index");
              await saved(b, 1, second.rev, past);
              await settle(p);
              compare("after a hidden secret moved past a visible one in twin B");
              assert.deepEqual(onPage(p.b, quiet), [], "nothing about the page reached the viewer");

              // In both, a save that changes the shared secret's text alone: the viewer takes that secret again, by a
              // `reset` of it alone, and the page's facts only where the text's links and images went with it
              // (ROOMS-ASTRA-02). Then in twin B alone a save of the hidden secret's text alone, its mentions kept,
              // which sends the viewer nothing.
              const textOf = (block: Block, words: string) => ({ ...block, content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] }) as Block;
              const beforeText = [p.a.messages.length, p.b.messages.length];
              for (const [side, t] of [a, b].entries()) {
                const now = await dmDocument(t, dms[side]!, "10.9.0.1", c.campaign, secret.page);
                await saved(t, side, now.rev, now.content.map((x) => (isSecret(x, secret.id) ? textOf(x, "The ferry runs late tonight") : x)));
              }
              await settle(p);
              compare("after a save that changed the shared secret alone");
              const [reset, ...rest] = onPage(p.a, beforeText[0]!);
              assert.deepEqual(reset && [reset.t, reset.doc], ["reset", secret.id], "a reset of the changed secret alone");
              assert.ok(
                rest.every((m) => m.t === "update" && m.facts !== undefined && Object.keys(m.secrets as object).join() === "order"),
                "then at most the page's facts, its secrets as they were",
              );
              assert.ok(rest.length <= 1, "facts once");
              const quietText = p.b.messages.length;
              const fourth = await dmDocument(b, dms[1]!, "10.9.0.1", c.campaign, secret.page);
              await saved(b, 1, fourth.rev, fourth.content.map((x) => (isSecret(x, passer.attrs!.id!) ? ({ ...x, content: passerWords("Put in and saved, naming ") } as Block) : x)));
              await settle(p);
              compare("after a save of a hidden secret alone in twin B");
              assert.deepEqual(onPage(p.b, quietText), [], "nothing about the page reached the viewer");

              // In twin B alone, a DM's letter in the hidden secret beside a body part that holds nothing, as one edit on
              // the DM's socket: it changes the secret alone, so nothing about the page reaches the viewer, and no relay
              // of the body is numbered for it (ruling 254, FABLE-18).
              const quietLetter = p.b.messages.length;
              const dm = dmSockets[1]!;
              const room = liveOf(b.app).rooms.get(c.campaign, secret.page);
              const hiddenDoc = room?.secrets.get(passer.attrs!.id!);
              assert.ok(room && hiddenDoc, "twin B's room holds the hidden secret");
              const dmTab = new Y.Doc({ gc: true });
              dmTab.clientID = DM_CLIENT;
              Y.applyUpdate(dmTab, Y.encodeStateAsUpdate(hiddenDoc.ydoc));
              const dmSv = Y.encodeStateVector(dmTab);
              const letterAt = firstText(dmTab.getXmlFragment(BODY_FRAGMENT));
              assert.ok(letterAt, "the hidden secret holds a line to type in");
              letterAt.insert(0, "A");
              const letterUpdate = Buffer.from(Y.encodeStateAsUpdate(dmTab, dmSv)).toString("base64");
              dmTab.destroy();
              const onDm = (t: string) => dm.messages.filter((m) => m.page === secret.page && m.t === t);
              const dmM = Math.max(...[...onDm("opened"), ...onDm("mode")].map((m) => Number(m.m)));
              // An update with no number, as one of facts alone, is no relay.
              const dmSeen = Math.max(0, ...onDm("update").flatMap((m) => (typeof m.no === "number" ? [m.no] : [])));
              const storedBefore = onDm("stored").length;
              dm.send({ t: "edit", page: secret.page, n: 1, m: dmM, seen: dmSeen, typed: true, parts: [{ doc: "body", history: room.body.history, update: "AAA=" }, { doc: passer.attrs!.id!, history: hiddenDoc.history, update: letterUpdate }] });
              await until("the DM's letter answered", () => [...onDm("accepted"), ...onDm("refused")].some((m) => m.n === 1), WAIT_MS);
              assert.deepEqual(onDm("refused"), [], "the DM's letter accepted");
              await until("the DM's letter stored", () => onDm("stored").length > storedBefore, WAIT_MS);
              await settle(p);
              compare("after a DM's letter in a hidden secret beside a body part that holds nothing, in twin B");
              assert.deepEqual(onPage(p.b, quietLetter), [], "nothing about the page reached the viewer");

              // In both, the shared secret moved to another index: its new anchor reaches the viewer, who reads it.
              const beforeMove = p.a.messages.length;
              for (const [side, t] of [a, b].entries()) {
                const now = await dmDocument(t, dms[side]!, "10.9.0.1", c.campaign, secret.page);
                const from = now.content.findIndex((x) => isSecret(x, secret.id));
                const [block] = now.content.splice(from, 1);
                if (now.content.slice(0, from).some((x) => x.type !== "secret")) now.content.unshift(block!);
                else now.content.push(block!);
                await saved(t, side, now.rev, now.content);
              }
              await settle(p);
              compare("after the shared secret moved");
              assert.ok(
                onPage(p.a, beforeMove).some((m) => m.t === "update" && (m.secrets as { anchors?: Record<string, string> } | undefined)?.anchors?.[secret.id] !== undefined),
                "the moved secret's new anchor reached the viewer",
              );

              // In both, a block put in before the shared secret and then deleted: each save changes the body, which
              // the viewer takes again, and the shared secret's anchor resolves to its index in each new body.
              for (const deleting of [false, true]) {
                for (const [side, t] of [a, b].entries()) {
                  const now = await dmDocument(t, dms[side]!, "10.9.0.1", c.campaign, secret.page);
                  const at = now.content.findIndex((x) => isSecret(x, secret.id));
                  const content = deleting ? now.content.filter((x, i) => !(i === at - 1 && x.type === "paragraph" && JSON.stringify(x).includes("Put in before"))) : [...now.content.slice(0, at), { type: "paragraph", content: [{ type: "text", text: "Put in before" }] } as Block, ...now.content.slice(at)];
                  await saved(t, side, now.rev, content);
                }
                await settle(p);
                compare(deleting ? "after a block before the shared secret was deleted" : "after a block was put in before the shared secret");
                const latest = await dmDocument(a, dms[0]!, "10.9.0.1", c.campaign, secret.page);
                const index: number = latest.content.slice(0, latest.content.findIndex((x) => isSecret(x, secret.id))).filter((x) => x.type !== "secret").length;
                const stream = comparableStream(p.a.messages) as Array<Record<string, unknown>>;
                const anchors = stream.filter((m) => m.page === secret.page && m.t === "update").map((m) => (m.secrets as { anchors?: Record<string, { at: unknown }> }).anchors?.[secret.id]).filter((x) => x !== undefined);
                assert.equal(anchors.at(-1)?.at, index, "the shared secret's anchor resolves to its index in the new body");
              }

              // A page's name hidden while, in twin B alone, only a hidden secret on the viewer's page mentions it:
              // the rewrite changes that secret alone, so nothing about the page reaches the viewer.
              if (lone) {
                const beforeLone = [p.a.messages.length, p.b.messages.length];
                await both((t, side) => call(t, dms[side], "10.9.0.1", "POST", `${route(lone.id)}/properties`, { alias: "The quiet one" }), "an alias only a hidden secret meets");
                await settle(p);
                compare("after a name only a hidden secret mentions was hidden");
                assert.deepEqual([onPage(p.a, beforeLone[0]!), onPage(p.b, beforeLone[1]!)], [[], []], "nothing about the page reached the viewer");
              }

              // An alias set with no room held rewrites the labels of the page it names and drops the body's state,
              // keeping the room's anchors, and then, in twin B alone, a save of a hidden secret alone makes every
              // anchor again in a build. The viewer opens the page again without the body's state, so it takes no
              // anchor (STORED-DOCS-OPUS-11).
              for (const s of builders) s.send({ t: "close", page: secret.page });
              // A ping answered after each close, so the builder's subscription is gone before its room unloads.
              for (const s of builders) {
                const pongs = s.messages.filter((m) => m.t === "pong").length;
                s.send({ t: "ping" });
                await until("the builder's close", () => s.messages.filter((m) => m.t === "pong").length > pongs, WAIT_MS);
              }
              for (const t of [a, b]) liveOf(t.app).rooms.unload(c.campaign, secret.page, "unknown");
              await both((t, side) => call(t, dms[side], "10.9.0.1", "POST", `${route(named.target!)}/properties`, { alias: "The Harbormaster" }), "an alias");
              await settle(p);
              const third = await dmDocument(b, dms[1]!, "10.9.0.1", c.campaign, secret.page);
              await saved(b, 1, third.rev, third.content.map((x) => (isSecret(x, passer.attrs!.id!) ? ({ ...x, content: passerWords("Saved alone, naming ") } as Block) : x)));
              await settle(p);
              const reopened = p.a.messages.length;
              for (const s of [p.a, p.b]) s.send({ t: "close", page: secret.page });
              const o = p.a.open(secret.page, device.preview);
              p.b.open(secret.page, device.preview);
              await answered(p, o);
              compare("after an alias and, in twin B, a hidden secret saved alone");
              const again = onPage(p.a, reopened).find((m) => m.t === "opened");
              assert.ok(again && (again.body as { state: string | null }).state === null, "the page opened again without the body's state");
              assert.ok((again.secrets as Array<Record<string, unknown>>).every((x) => !("anchor" in x)), "and with no anchor");

              // In twin B alone, the hidden secret deleted: nothing about the page reaches the viewer (ROOMS-FABLE-6).
              const quietDelete = p.b.messages.length;
              const last = await dmDocument(b, dms[1]!, "10.9.0.1", c.campaign, secret.page);
              const kept = last.content.filter((x) => !isSecret(x, passer.attrs!.id!));
              const deleted = await b.app.inject({
                method: "POST",
                url: `${route(secret.page)}/body`,
                remoteAddress: "10.9.0.1",
                headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: dms[1]!.cookie, [PAGE_SESSION_HEADER]: dms[1]!.id },
                payload: JSON.stringify({ baseRev: last.rev, saveId: randomUUID(), doc: { type: "doc", content: kept }, newLinks: {}, deleted: [passer.attrs!.id!] }),
              });
              assert.equal(deleted.statusCode, 200, `a DM's deletion: ${deleted.body}`);
              await settle(p);
              compare("after a hidden secret deleted in twin B");
              assert.deepEqual(onPage(p.b, quietDelete), [], "nothing about the page reached the viewer");
            } finally {
              await moveBudget(over);
            }

            await both((t, side) => call(t, dms[side], "10.9.0.1", "POST", `${route(secret.page)}/audience`, { audience: "dms", item: { kind: "secret", id: secret.id } }), "hiding a secret");
          }
          // A trash, since a page's audience can be refused for a secret on it the viewer cannot read, which differs between the twins.
          if (hide) await both((t, side) => call(t, dms[side], "10.9.0.1", "DELETE", route(hide.id)), "a trash of a page it reads");
          if (own) {
            const writer = c.viewer.writes[0]!;
            const mine = sessionOf(writer, c.viewer.account!);
            await both((t) => call(t, mine, writer.ip, "DELETE", route(own.id)), "a trash of the viewer's own page");
            await both((t) => call(t, mine, writer.ip, "POST", `${route(own.id)}/restore`), "its restore");

            // Opened again in edit mode, so a room holds it in each twin: the viewer's edit its room takes is stored, refused
            // once its writers' budget is full in both, and stored on the room's retry once there is room, each told to
            // the viewer alike, and an edit under a history the page no longer holds is refused alike (section 5.8,
            // D-261222-140, OPUS-6).
            for (const s of [p.a, p.b]) s.send({ t: "close", page: own.id });
            const o = p.a.open(own.id);
            assert.equal(p.b.open(own.id), o);
            await answered(p, o);
            assert.equal(p.a.messages.find((m) => m.t === "opened" && m.o === o)?.mode, "edit", "the viewer writes its own page");
            const budget = async (t: LiveTwin) =>
              BigInt((await t.owner.query<{ bytes: string }>("select coalesce(sum(bytes), 0)::text as bytes from page_bytes where campaign_id = $1 and owner_id is not distinct from $2", [c.campaign, own.owner])).rows[0]!.bytes);
            const addBudget = (t: LiveTwin, by: bigint) =>
              t.owner.query("insert into page_bytes as b (campaign_id, owner_id, bytes) values ($1, $2, $3) on conflict (campaign_id, owner_id) do update set bytes = b.bytes + excluded.bytes", [c.campaign, own.owner, by.toString()]);
            const tabs = new Map([p.a, p.b].map((s) => [s, ownTab(s, own.id, o)] as const));
            /** The viewer's edit `n` on each twin's socket, answered in both. */
            const take = async (n: number, history?: string) => {
              for (const s of [p.a, p.b]) s.send(tabs.get(s)!.typed(n, history));
              await until("the edits' answers", () => [p.a, p.b].every((s) => s.messages.some((m) => (m.t === "accepted" || m.t === "refused") && m.page === own.id && m.n === n)), WAIT_MS);
            };
            const told = (s: TestSocket, t: string, count: number) => s.messages.filter((m) => m.t === t && m.page === own.id).length >= count;
            // Twin B's budget may differ in rows the viewer cannot read, so it takes twin A's for these stores.
            const over = (await budget(b)) - (await budget(a));
            await addBudget(b, -over);
            try {
              await take(1);
              await until("the viewer's store", () => told(p.a, "stored", 1) && told(p.b, "stored", 1), WAIT_MS);
              const full = 2n ** 40n;
              for (const t of [a, b]) await addBudget(t, full);
              await take(2);
              await until("the refused store", () => told(p.a, "unstored", 1) && told(p.b, "unstored", 1), WAIT_MS);
              for (const t of [a, b]) await addBudget(t, -full);
              await until("the store on the retry", () => told(p.a, "stored", 2) && told(p.b, "stored", 2), WAIT_MS);
              await take(3, randomUUID());
              for (const s of [p.a, p.b]) assert.ok(s.messages.some((m) => m.t === "refused" && m.n === 3 && m.why === "stale"), "an edit under another history refused stale");
            } finally {
              await addBudget(b, over);
            }
            await settle(p);
            compare("after the viewer's own page was stored, refused for its budget and stored again");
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
          for (const s of [p.a, p.b, ...builders]) s.ws.close();
          await Promise.all([p.a, p.b, ...builders].map((s) => s.closed));
        }
        const logs = `${a.log.text}\n${b.log.text}`;
        for (const [canary, what] of canaries.text) assert.ok(!logs.includes(canary), `${VIEWER_LABELS[name]}: a log line holds ${what} (${canary})`);
        for (const [canary, what] of canaries.ids) if (what === IMAGE_CANARY) assert.ok(!logs.includes(canary), `${VIEWER_LABELS[name]}: a log line holds ${what} (${canary})`);
        // Every write of a document's JSON, the fixtures' own included, drops its state, so no room meets a stale one.
        assert.ok(!logs.includes("document state differs from its JSON"), `${VIEWER_LABELS[name]}: a room loaded a state that held other text than its JSON`);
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
