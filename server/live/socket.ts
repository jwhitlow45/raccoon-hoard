import { createHash, randomBytes, randomUUID } from "node:crypto";
import fastifyWebsocket from "@fastify/websocket";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { RawData, WebSocket } from "ws";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import type { Role } from "#shared/campaigns.ts";
import { sha256 } from "#core/server/tokens.ts";
import { CLOSE, CLOSE_GRACE_MS, FRAME_RATE, HELLO_MS, LIVE_VERSION, MAX_FRAME_BYTES, MEMBER_COLORS, OTHER_RATE, RECEIVED_BYTES, SERVER_PING_MS, type SocketCap } from "#shared/live/limits.ts";
import { ClientMessage } from "#shared/live/messages.ts";
import { clientIp } from "../auth/clientIp.ts";
import { ipKey } from "../auth/ipKey.ts";
import { onSessionsEnded, type SessionStore } from "../auth/sessions.ts";
import { isUuid, withScope } from "../campaigns/scope.ts";
import type { Config } from "../config.ts";
import type { PageDeps } from "../pages/pages.ts";
import { Allowances, RateGate, ReceivedAcross, type Clock } from "./budgets.ts";
import { ApplyClock, APPLY_CPU_MS } from "./conflicts.ts";
import { planCorrections } from "./corrections.ts";
import type { HttpConnections } from "./connections.ts";
import { cut, deliver, LatestAnswer, ping, pong, SendBuffers, shut, type SendLimits } from "./deliver.ts";
import { EditDoor } from "./door.ts";
import { JoinBytes, listsPast } from "./editFrames.ts";
import { LiveEdits } from "./edits.ts";
import { Executors, WaitingInput, type ExecutorLimits } from "./executor.ts";
import { HoldCapacity, Holds, type HoldLimits } from "./holds.ts";
import { LivePages, readAccess, type Opening, type PageSocket, type Subscription } from "./pages.ts";
import { Rechecks } from "./rechecks.ts";
import { isStateVector, loadRoom, Rooms } from "./rooms.ts";
import { SeatRegistry, type Caps, type Seat } from "./registry.ts";
import { Settler, type SettleOptions } from "./settle.ts";
import { currentDms, roomStore } from "./stores.ts";

/**
 * The live socket, `GET /api/campaigns/:id/live` (docs/design/m5-coediting.md,
 * sections 4, 5.1, 7 and 9): one WebSocket a tab for the open campaign.
 *
 * Every check runs in the route's `preHandler`, before the upgrade, and a
 * refusal is an HTTP answer: the exact Origin (`403 cross_origin`, a
 * missing one and `null` included), the session (`401 no_session`), the
 * membership read under the policies, an unknown campaign and one the
 * account left answering alike (`404 not_found`), and the caps
 * (`429 too_many_sockets`, naming whose cap). The seat is taken before the
 * last read of the session and the membership, so a sign-out or a removal
 * in between finds it (M5D-OPUS-33), and that read compares the cookie's
 * token, read again with no memo, so a password change's rotation in
 * between refuses the old cookie (D-261223-110). The upgrade is a GET,
 * which the CSRF check passes, so the Origin check here is the socket's
 * own gate, as in RaccoonVTT.
 *
 * A browser shows a refused upgrade to the page only as `1006`, so a plain
 * GET of the route, the tab's question after upgrades that never opened,
 * runs the same checks but the Origin's, takes no seat and changes
 * nothing, and answers `204` when an upgrade would pass them
 * (D-261223-112).
 *
 * After the upgrade, every frame is counted before it is parsed, then read
 * as JSON against the closed union of shared/live/messages.ts. A binary
 * frame, one that does not parse, a type outside the union, a message
 * before `hello` and a second `hello` close the socket `4003`, and no
 * `hello` within 10 seconds closes it `4002`, which the client retries.
 * `hello` names the session the tab holds, and another one than the
 * cookie's closes `4001`, and a version other than the server's `4005`.
 * The server pings every 30 seconds with a payload of its own and ends a
 * socket that did not echo the last one. A session that ends, a member who leaves or is removed,
 * and a campaign deleted close the socket `4001`, and shutdown closes every
 * socket `1012`. An overloaded or abusive socket is ended at once, logged
 * `1013` or `4008` (D-261223-109).
 *
 * The upgrade's order of checks follows raccoon-vtt's server/rooms/ws.ts at
 * commit 8f2aff5f790f, and the shutdown's close its `preClose`, written
 * for Hoard (D-261222-129). Message bodies are never logged (section 9).
 */

/** The server's ping payload, random each ping. */
const PING_BYTES = 8;
/** A control frame from a client: 2 bytes of header and a 4-byte mask, its payload under 126 bytes. */
const MASKED_CONTROL_HEADER_BYTES = 6;

export type LiveOptions = {
  caps?: Partial<Caps>;
  sendLimits?: Partial<SendLimits>;
  helloMs?: number;
  pingMs?: number;
  closeGraceMs?: number;
  /** The clock every socket's rates read. Tests move it by hand. */
  now?: Clock;
  /** Each account's waiting bounds on an executor, and the server's waiting input. */
  waiting?: Partial<ExecutorLimits> & { server?: number; floor?: number };
  holds?: Partial<HoldLimits>;
  settle?: SettleOptions;
  /** How often each campaign's executor checks its sockets. */
  checkMs?: number;
  /** A room's unload timers, after its last subscription in edit mode closes and after its load, and the draw of each build's client. */
  rooms?: { leftMs?: number; idleMs?: number; draw?: () => number };
  /** A socket's bound on received bytes, its floor of them and the cap above the floors across the server. */
  received?: { socket?: number; floor?: number; cap?: number };
  /** Each account's allowance of thread time for its edits, and the edit's clock, in milliseconds. */
  allowance?: { ms?: number; perSecondMs?: number };
  editClockMs?: number;
};

/** `pages` is the page routes' own budget, limits and disk, which a room's store meets as a save does (section 5.8). */
export type LiveDeps = { config: Config; pool: pg.Pool; sessions: SessionStore; connections: HttpConnections; pages: PageDeps; options?: LiveOptions };

/** One open socket. */
export class LiveSocket implements PageSocket {
  readonly id = randomUUID();
  readonly ws: WebSocket;
  readonly seat: Seat;
  readonly frames: RateGate;
  readonly other: RateGate;
  readonly name: string;
  helloed = false;
  /** The tab `hello` named. */
  tab: string | null = null;
  alive = true;
  /** The payload of the server's last ping, which only its own pong echoes. */
  pingData: Buffer | null = null;
  queued = 0;
  settled = false;
  closing = false;
  /** The code the server chose to close or end the socket with, null when it chose none. */
  closedWith: number | null = null;
  readonly timers = new Set<NodeJS.Timeout>();
  readonly pages = new Map<string, Subscription>();
  readonly opening = new Map<string, Opening>();
  readonly waiting = new Set<() => boolean>();
  modes = 0;
  busySince: number | null = null;
  busyLast: number | null = null;
  /** The most pages open at once, for the close's line. */
  mostPages = 0;

  constructor(ws: WebSocket, seat: Seat, name: string, now: number) {
    this.ws = ws;
    this.seat = seat;
    this.name = name;
    this.frames = new RateGate(FRAME_RATE, now);
    this.other = new RateGate(OTHER_RATE, now);
  }

  get account(): string {
    return this.seat.account;
  }

  /** The member's role, as the seat keeps it from the latest membership read. */
  get role(): Role {
    return this.seat.role!;
  }

  get session(): string {
    return this.seat.session;
  }

  get address(): string {
    return this.seat.address;
  }

  get campaign(): string {
    return this.seat.campaign;
  }

  clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

/** What the app's tests read of its live sockets. */
export type Live = {
  readonly registry: SeatRegistry;
  readonly buffers: SendBuffers;
  readonly sockets: ReadonlySet<LiveSocket>;
  readonly connections: HttpConnections;
  readonly executors: Executors;
  readonly pages: LivePages;
  readonly rooms: Rooms;
  readonly rechecks: Rechecks<LiveSocket>;
  readonly holds: Holds;
  readonly settler: Settler;
  readonly received: ReceivedAcross;
  readonly door: EditDoor;
  readonly edits: LiveEdits;
  readonly allowances: Allowances;
  readonly joins: JoinBytes;
};

const lives = new WeakMap<FastifyInstance, Live>();

/** The socket's route, as Fastify names it once routed. */
const LIVE_ROUTE = "/api/campaigns/:id/live";

/** The app's live sockets, for the tests. */
export function liveOf(app: FastifyInstance): Live {
  const live = lives.get(app);
  if (!live) throw new Error("no live sockets for this app");
  return live;
}

/** One of the 8 colors by account ID, the same on every server and every load (D-261222-12). */
export function memberColor(accountId: string): number {
  return createHash("sha256").update(accountId).digest()[0]! % MEMBER_COLORS;
}

type Member = { role: Role; name: string };

/**
 * The account's role and display name in the campaign, read under the
 * campaign's policies as the account, with whether the session is still
 * live, in one transaction, and with `token`, whether the session still
 * holds that cookie's token. Null role for a campaign the account cannot
 * read, an unknown one and one it left alike.
 */
async function readActor(pool: pg.Pool, session: string, account: string, campaign: string, token?: string): Promise<{ live: boolean; member: Member | null }> {
  // A recheck runs in the async context of whatever request started the executor's turn, so its read must mark no work done there.
  const read = async (tx: pg.PoolClient) => {
    const { rows } = await tx.query<{ live: boolean; role: Role | null; name: string | null }>(
      `select exists (select 1 from auth_sessions where id = $3 and user_id = $2 and expires_at > now() and ($4::bytea is null or token_hash = $4)) as live,
              m.role, u.display_name as name
       from (select 1) one
       left join campaign_members m on m.campaign_id = $1 and m.account_id = $2
       left join users u on u.id = m.account_id`,
      [campaign, account, session, token === undefined ? null : sha256(token)],
    );
    const row = rows[0];
    return { live: row?.live === true, member: row?.role && row.name !== null ? { role: row.role, name: row.name } : null };
  };
  return withScope(pool, { account, campaign }, read, { readsOnly: true });
}

type Admitted = { seat: Seat; name: string };

/**
 * Each membership read's turn, taken as it begins. A read sets a seat's
 * role only when it began after the read that last set it, so an
 * admission read that answers late never replaces a newer recheck's role
 * (D-261223-111).
 */
let readTurns = 0;

function setRole(seat: Seat, turn: number, role: Role): void {
  if (turn <= seat.roleRead) return;
  seat.role = role;
  seat.roleRead = turn;
}

/**
 * Registers the WebSocket plugin, which must come before every other hook
 * so its own marks an upgrade before any hook can refuse it, and its close
 * of a refused upgrade's connection always runs. Answers the function that
 * adds the socket's route, which goes after the request limiter and the
 * preview's hook, so both cover it.
 */
export async function registerLive(app: FastifyInstance, deps: LiveDeps): Promise<{ route: () => void; holds: Holds }> {
  const { config, pool, sessions, connections } = deps;
  const opts = deps.options ?? {};
  const now = opts.now ?? Date.now;
  const helloMs = opts.helloMs ?? HELLO_MS;
  const pingMs = opts.pingMs ?? SERVER_PING_MS;
  const graceMs = opts.closeGraceMs ?? CLOSE_GRACE_MS;
  const trustCf = config.TRUST_CF_CONNECTING_IP === "1";
  const registry = new SeatRegistry(opts.caps);
  const buffers = new SendBuffers(opts.sendLimits, now);
  const receivedMax = opts.received?.socket ?? RECEIVED_BYTES;
  const across = new ReceivedAcross(opts.received);
  const sockets = new Set<LiveSocket>();
  const bySocket = new WeakMap<WebSocket, LiveSocket>();
  const admitted = new WeakMap<FastifyRequest, Admitted>();
  const executors = new Executors({ input: new WaitingInput(opts.waiting ?? {}), limits: opts.waiting ?? {} });
  // The pool's own settings, so the settler reaches the same database as the same role, outside the pool.
  const settler = new Settler(pool.options, app.log, opts.settle);
  // The holds are made below, from the rechecks these pages feed, and asked only once a socket opens a page.
  const { draw, ...roomTimers } = opts.rooms ?? {};
  const rooms = new Rooms({
    load: loadRoom(pool, app.log, undefined, draw),
    executors,
    log: app.log,
    ...roomTimers,
    ...(draw === undefined ? {} : { draw }),
    // A store runs as a writer of the page, each checked again under the campaign's lock: an author of its edits, an
    // account with the page open in edit mode, its loader, and for a DM page's last store a DM among the members with a
    // socket on the campaign (section 2, D-261222-19).
    store: roomStore({
      pool,
      pages: deps.pages,
      editors: (campaign, page) => [...new Set(checks.socketsOf(campaign).flatMap((s) => (s.pages.get(page)?.mode === "edit" ? [s.account] : [])))],
      members: (campaign) => [...new Set(checks.socketsOf(campaign).map((s) => s.account))],
    }),
    told: {
      stored: (room, rev, docs, marks) => pages.stored(room, rev, docs, marks),
      unstored: (room, doc, why) => pages.unstored(room, doc, why),
      lost: (room, docs) => pages.lost(room, docs),
      changed: (room, docs) => pages.changed(room, docs),
      compacted: (room, was) => pages.compacted(room, was),
      loaded: (room) => pages.loaded(room),
    },
  });
  const door = new EditDoor({ rooms, log: app.log, ...(opts.editClockMs === undefined ? {} : { clockMs: opts.editClockMs }) });
  const pages = new LivePages({
    door,
    read: readAccess(pool),
    followed: (campaign, page) => holds.followed(campaign, page),
    executors,
    rooms,
    socketsOf: (campaign) => checks.socketsOf(campaign),
    dms: (campaign, readers) => currentDms(pool, campaign, readers),
    buffers,
    log: app.log,
    close: (s, code, reason) => shut(s, code, reason, graceMs),
    now,
  });
  const checks = new Rechecks<LiveSocket>({
    executors,
    seatsOf: (campaign) => registry.seatsOf(campaign),
    pages,
    log: app.log,
    readMember: async (session, account, campaign) => {
      const turn = ++readTurns;
      return { turn, ...(await readActor(pool, session, account, campaign)) };
    },
    setRole,
    ...(opts.checkMs === undefined ? {} : { checkMs: opts.checkMs }),
  });
  const holds = new Holds({
    executors,
    settler,
    log: app.log,
    recheck: (campaign, page, outcome) => checks.recheck(campaign, page, outcome),
    capacity: new HoldCapacity(opts.holds ?? {}),
    live: (campaign, page) => pages.live(campaign, page),
    storeRoom: (campaign, page, unless) => rooms.storeNow(campaign, page, unless),
  });
  const allowances = new Allowances(now, opts.allowance);
  const joins = new JoinBytes();
  const edits = new LiveEdits({
    rooms,
    door,
    pages,
    // Each edit's corrections, read under its sender's scope as a save reads them, with the time of its task.
    plan: (ask) =>
      withScope(
        pool,
        { account: ask.account, campaign: ask.campaign },
        async (tx) => {
          const clock = new ApplyClock(APPLY_CPU_MS);
          const plans = await planCorrections(tx, ask.campaign, ask.page, ask.owner, ask.changed, ask.links, ask.handles, clock);
          if (plans === "invalid") return "invalid";
          const { rows } = await tx.query<{ at: string }>("select clock_timestamp()::text as at");
          return { plans, at: rows[0]!.at, ms: clock.used };
        },
        { readsOnly: true },
      ),
    allowances,
    joins,
    buffers,
    log: app.log,
    close: (s, code, reason) => shut(s, code, reason, graceMs),
    abuse: (s, rate) => {
      if (s.closing) return;
      app.log.warn({ campaignId: s.campaign, accountId: s.account, socketId: s.id, rate }, "socket abuse");
      cut(s, CLOSE.abuse);
    },
    now,
  });
  const live: Live = { registry, buffers, sockets, connections, executors, pages, rooms, rechecks: checks, holds, settler, received: across, door, edits, allowances, joins };
  lives.set(app, live);

  // A session's end closes its sockets right after its commit (D-261222-14).
  // A change of membership runs under its campaign's hold, whose recheck
  // reads every seat of the campaign before the route answers, those still
  // upgrading included (server/live/rechecks.ts). The admin command runs
  // in a process of its own, which no listener here hears: each
  // campaign's 60-second check closes those.
  const stopSessions = onSessionsEnded((ids) => void registry.endSessions(ids));
  app.addHook("onClose", async () => {
    stopSessions();
    checks.stop();
    await rooms.stop();
    await settler.close();
  });

  const refuse = (req: FastifyRequest, reply: FastifyReply, status: number, reason: ApiErrorCode, campaignId?: string, cap?: SocketCap) => {
    req.log.info({ reason, ...(campaignId ? { campaignId } : {}), ...(cap ? { cap } : {}) }, "socket refused");
    return reply.code(status).send(cap ? { error: reason, cap } : { error: reason });
  };

  // Without CF-Connecting-IP every visitor behind the proxy reaches the app
  // from its address, so the cap by address is the whole site's. Said once,
  // at the first refusal by it, since a refusal a minute would bury it.
  let sharedSaid = false;
  const refusedBy = <T extends SocketCap | null>(cap: T): T => {
    if (cap === "address" && !trustCf && !sharedSaid) {
      sharedSaid = true;
      app.log.warn({ cap, setting: "TRUST_CF_CONNECTING_IP" }, "sockets refused by the cap by address, which every visitor shares while TRUST_CF_CONNECTING_IP is off");
    }
    return cap;
  };

  // The tab's question: an upgrade's checks but the Origin's, since a
  // browser sends none on its own site's GET, with no seat taken and
  // nothing changed. A preview is refused before it, as on the upgrade, by
  // the preview's hook. Refusals are the request's own line, not
  // `socket refused`, so a tab asking once a minute writes nothing more.
  const question = async (req: FastifyRequest, reply: FastifyReply) => {
    const session = await sessions.session(req);
    if (!session) return reply.code(401).send({ error: "no_session" satisfies ApiErrorCode });
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(404).send({ error: "not_found" satisfies ApiErrorCode });
    const campaign = id.toLowerCase();
    const actor = await readActor(pool, session.sessionId, session.accountId, campaign);
    if (!actor.live) return reply.code(401).send({ error: "no_session" satisfies ApiErrorCode });
    if (!actor.member) return reply.code(404).send({ error: "not_found" satisfies ApiErrorCode });
    const cap = refusedBy(registry.refuses(session.sessionId, ipKey(clientIp(req, trustCf)), session.accountId));
    if (cap !== null) return reply.code(429).send({ error: "too_many_sockets" satisfies ApiErrorCode, cap });
    return reply.code(204).send();
  };

  await app.register(fastifyWebsocket, {
    // Compression stays off: a frame compressed with others' text beside a
    // reader's own would let its size tell what it holds, and each socket's
    // compressor would cost memory the budget does not hold.
    //
    // ws keeps the network reads an unfinished frame came in, whole, so a
    // frame may come in at most 64 of them. It keeps the fragments of an
    // unfinished message too, copied, and raises no event for one, so a
    // message may come in one fragment only. The byte bound in `open` is the
    // first line, these the second (D-261223-103).
    //
    // The received bytes are judged as ws reads each network read, so its
    // messages and pongs must come in the same call (`allowSynchronousEvents`,
    // pinned against a change of ws's default). It answers no ping itself
    // (`autoPong`): the socket answers one at a time, the latest ping.
    options: { maxPayload: MAX_FRAME_BYTES, maxFragments: 1, maxBufferedChunks: 64, perMessageDeflate: false, allowSynchronousEvents: true, autoPong: false },
    errorHandler(error, socket, request) {
      request.log.warn({ err: error }, "websocket error");
      // ws closes a socket itself for a frame it refuses, `1009` past the
      // frame's bound, before it tells of the error: that close goes out,
      // and a peer that never answers it is cut off after a moment. The
      // code ws sent is the one the server chose.
      const live = bySocket.get(socket);
      if (live && live.closedWith === null) live.closedWith = wsCloseCode(error);
      if (socket.readyState === socket.CLOSING) {
        setTimeout(() => socket.terminate(), graceMs).unref();
        return;
      }
      socket.terminate();
    },
    // Shutdown's `1012` (section 6): every socket closes before the HTTP
    // connections and the pool, and one slow to answer is cut off, so the
    // stop never waits out ws's own close timeout. While the server closes,
    // Fastify answers new requests `503`, and with every upgrade listener
    // gone an upgrade reaches it as an ordinary request.
    preClose(done) {
      const started = Date.now();
      this.server.removeAllListeners("upgrade");
      const open = [...sockets];
      for (const s of open) shut(s, CLOSE.restarting, "restarting", graceMs);
      this.websocketServer.close();
      void allClosed(open, graceMs + 1_000).then((cutOff) => {
        this.log.info({ sockets: open.length, cutOff, tookMs: Date.now() - started }, "shutdown: sockets closed");
        done();
      });
    },
  });

  // An upgrade anywhere but the socket's route is refused before it can
  // become a socket, by the routed path and method, so no encoding of the
  // path and no other route reaches the plugin's own upgrade, which would
  // answer `101` and log the URL. Before the limiter: it reads nothing. The
  // plugin's close of a refused upgrade's connection then runs
  // (D-261223-101).
  app.addHook("onRequest", async (req, reply) => {
    if (!req.ws || (req.method === "GET" && req.routeOptions.url === LIVE_ROUTE)) return undefined;
    return refuse(req, reply, 404, "not_found");
  });

  const route = () =>
    app.route({
      method: "GET",
      url: LIVE_ROUTE,
      preHandler: async (req, reply) => {
        // A request that is no upgrade is the tab's question, which the handler answers without a seat.
        if (!req.ws) return undefined;
        if (req.headers.origin !== config.publicOrigin) return refuse(req, reply, 403, "cross_origin");
        const session = await sessions.session(req);
        if (!session) return refuse(req, reply, 401, "no_session");
        const { id } = req.params as { id: string };
        if (!isUuid(id)) return refuse(req, reply, 404, "not_found");
        const campaign = id.toLowerCase();
        const first = await readActor(pool, session.sessionId, session.accountId, campaign);
        if (!first.live) return refuse(req, reply, 401, "no_session", campaign);
        if (!first.member) return refuse(req, reply, 404, "not_found", campaign);
        const address = ipKey(clientIp(req, trustCf));
        const seat = registry.take({ session: session.sessionId, account: session.accountId, campaign, address });
        if ("refused" in seat) return refuse(req, reply, 429, "too_many_sockets", campaign, refusedBy(seat.refused));
        // However the upgrade ends, its seat goes with its connection. One
        // reset during an earlier wait has closed already, and its close
        // will not come again (D-261223-102).
        const connection = req.raw.socket;
        connection.once("close", () => registry.release(seat));
        if (connection.destroyed) {
          registry.release(seat);
          reply.hijack();
          return undefined;
        }
        // Read with the cookie's own token, not the request's memo of its
        // session, so a rotation since the first read refuses the old cookie.
        const turn = ++readTurns;
        const last = await readActor(pool, session.sessionId, session.accountId, campaign, req.cookies[sessions.cookie.name] ?? "");
        if (!last.live || seat.ended) {
          registry.release(seat);
          return refuse(req, reply, 401, "no_session", campaign);
        }
        if (!last.member) {
          registry.release(seat);
          return refuse(req, reply, 404, "not_found", campaign);
        }
        setRole(seat, turn, last.member.role);
        admitted.set(req, { seat, name: last.member.name });
        return undefined;
      },
      handler: question,
      wsHandler: (ws, req) => {
        const entry = admitted.get(req);
        connections.upgraded(req.raw.socket);
        if (!entry) {
          ws.terminate();
          return;
        }
        open(ws, req, entry);
      },
    });

  const open = (ws: WebSocket, req: FastifyRequest, { seat, name }: Admitted): void => {
    const s = new LiveSocket(ws, seat, name, now());
    sockets.add(s);
    checks.attach(s);
    bySocket.set(ws, s);
    const log = req.log;
    const pongs = new LatestAnswer<Buffer>((data, written) => pong(s, data, written));
    const pongMessages = new LatestAnswer<null>((_ping, written) => deliver(s, { t: "pong" }, buffers, log, written));
    const ids = () => ({ campaignId: s.campaign, accountId: s.account, socketId: s.id });
    log.info(ids(), "socket opened");

    const close = (code: number, reason: string) => shut(s, code, reason, graceMs);
    const violation = (reason: string) => close(CLOSE.violation, reason);
    // An abusive peer would not read a close frame either, and its frames go
    // on arriving until it is gone, so it is ended at once and writes one
    // line (D-261223-109).
    const abuse = (rate: "frames" | "other") => {
      if (s.closing) return;
      log.warn({ ...ids(), rate }, "socket abuse");
      cut(s, CLOSE.abuse);
    };

    seat.onEnded = () => close(CLOSE.ended, "ended");

    // Bytes received since the last whole message, counted as they arrive,
    // before ws reads them, so no fragment or control frame resets the
    // count (D-261223-103). A whole message sets it to what ws holds behind
    // it, which counts toward the next. The bound is judged once ws has read
    // the chunk, since ws emits its messages as it reads, so whole messages
    // that arrive together in one read never count toward it, as an honest
    // tab's do when its network hands them over at once.
    //
    // Across the server the sockets hold at most `across.cap` above their floors, and the socket whose read passes it
    // is cut, logged `1013`, and nobody else. What counts there is what the socket keeps alive: an unfinished frame's
    // first bytes keep the whole network read they came in, the whole messages before them in it included, so those
    // bytes count too until the next whole message. A closing socket counts nothing, so the bytes of a socket cut go back at once,
    // before the next read of another socket is judged (D-261225-60).
    const connection = req.raw.socket;
    let received = 0;
    // What the socket keeps alive beyond `received`: the bytes before an unfinished frame's first bytes in their read.
    let kept = 0;
    let lastRead = 0;
    const setReceived = (bytes: number, keeping = kept) => {
      const before = received + kept;
      received = s.closing ? 0 : bytes;
      kept = s.closing ? 0 : keeping;
      across.moved(before, received + kept);
    };
    const counted = (chunk: Buffer) => {
      lastRead = chunk.length;
      setReceived(received + chunk.length);
    };
    const judged = () => {
      if (s.closing) return;
      if (received > receivedMax) {
        log.warn({ ...ids(), bytes: received }, "socket received too much");
        cut(s, CLOSE.tooBig);
      } else if (across.past(received + kept)) {
        log.warn({ ...ids(), bytes: received + kept, cap: "server" }, "socket received too much");
        cut(s, CLOSE.overloaded);
      } else {
        return;
      }
      setReceived(0);
    };
    connection.prependListener("data", counted);
    connection.on("data", judged);
    ws.once("close", () => {
      connection.removeListener("data", counted);
      connection.removeListener("data", judged);
      setReceived(0, 0);
    });

    // Pings and pongs count in the frame rate as messages do, until the
    // socket closes. Fragments raise no event, so `maxFragments` holds them.
    const control = () => {
      if (!s.closing && s.frames.accept(now()) === "abuse") abuse("frames");
    };
    // A peer's own ping is answered once its last answer is written, the
    // latest one that came meanwhile, so a peer that pings and never reads
    // holds one pong, and the last ping of a burst gets its own. A waiting
    // ping's payload is copied, since ws may hand it over as a view into the
    // whole network read it came in.
    ws.on("ping", (data: Buffer) => {
      control();
      pongs.answer(Buffer.from(data));
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      try {
        const ahead = readAhead(ws);
        setReceived(ahead, ahead > 0 ? Math.max(0, lastRead - ahead) : 0);
        // Every frame is counted before it is read, those of a closing socket too.
        const verdict = s.frames.accept(now());
        if (verdict === "abuse") return abuse("frames");
        if (verdict === "drop" || s.closing) return;
        if (isBinary) return violation("binary frame");
        const text = textOf(data);
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return violation("not json");
        }
        // Each list a frame names is counted before the schema reads it.
        if (listsPast(json)) return violation("past a list's bound");
        const parsed = ClientMessage.safeParse(json);
        if (!parsed.success) return violation("not a message");
        const msg = parsed.data;
        if (msg.t === "hello") {
          if (s.helloed) return violation("second hello");
          s.helloed = true;
          if (msg.session !== s.session) return close(CLOSE.ended, "another session");
          if (msg.v !== LIVE_VERSION) return close(CLOSE.version, "version");
          s.tab = msg.tab;
          deliver(s, { t: "welcome", v: LIVE_VERSION, member: s.account, name: s.name, color: memberColor(s.account) }, buffers, log);
          return;
        }
        if (!s.helloed) return violation("before hello");
        // An edit meets the edit rates, and every other message the rate of `open`, `close` and `ping`.
        if (msg.t === "edit") {
          edits.receive(s, msg, Buffer.byteLength(text));
          return;
        }
        const other = s.other.accept(now());
        if (other === "abuse") return abuse("other");
        if (other === "drop") return;
        if (msg.t === "ping") {
          // One `pong` on its way at a time, and the latest `ping` answered, as for a protocol ping.
          pongMessages.answer(null);
          return;
        }
        // An open or a close waits on the campaign's executor as its frame's bytes.
        const bytes = Buffer.byteLength(text);
        if (msg.t === "open") {
          if (msg.have && !Object.values(msg.have).every((h) => isStateVector(h.sv))) return violation("not a state vector");
          // A preview is a DM's alone: anyone else's reads as a page they may not read.
          pages.open(s, msg.page, msg.preview ?? null, msg.o, bytes, msg.have, msg.stream ?? null);
          return;
        }
        pages.close(s, msg.page, bytes);
      } catch (err) {
        log.error({ err, ...ids() }, "live message failed");
        close(CLOSE.internal, "internal error");
      }
    });

    // Only the pong that echoes the server's own last ping keeps the socket,
    // as a browser's does by the protocol, so a peer that never reads cannot
    // keep itself alive with pongs of its own (M5A1-FABLE-26). That pong's
    // bytes come off the received count, at most one a ping, so a tab that
    // only answers pings for hours is never cut for them (M5A1-FABLE-19).
    ws.on("pong", (data: Buffer) => {
      control();
      if (s.alive || s.pingData === null || !data.equals(s.pingData)) return;
      s.alive = true;
      setReceived(Math.max(0, received - (MASKED_CONTROL_HEADER_BYTES + data.length)));
    });

    // `code` is what the connection reported, `1006` for one ended at once,
    // and `closedWith` the code the server chose, null when it chose none:
    // the peer closed first, or it stopped answering pings. So a line never
    // reads as the other (D-261223-109).
    ws.on("close", (code: number) => {
      sockets.delete(s);
      checks.detach(s);
      pages.detach(s);
      const accepted = edits.detach(s);
      s.clearTimers();
      buffers.settle(s);
      registry.release(seat);
      seat.onEnded = null;
      log.info({ ...ids(), code, closedWith: s.closedWith, pages: s.mostPages, edits: accepted }, "socket closed");
    });

    const later = (ms: number, fn: () => void) => {
      const timer = setTimeout(() => {
        s.timers.delete(timer);
        if (!s.closing) fn();
      }, ms);
      s.timers.add(timer);
    };
    later(helloMs, () => {
      if (!s.helloed) close(CLOSE.noHello, "no hello");
    });
    const heartbeat = () => {
      if (!s.alive) {
        cut(s, null);
        return;
      }
      s.alive = false;
      s.pingData = randomBytes(PING_BYTES);
      ping(s, s.pingData);
      later(pingMs, heartbeat);
    };
    later(pingMs, heartbeat);

    // A session that ended or a member who left between the last read and now.
    if (seat.ended) close(CLOSE.ended, "ended");
  };

  return { route: () => void route(), holds };
}

/**
 * The bytes ws holds that no whole message has used yet. ws does not say,
 * so this reads its receiver's own count, and fails loudly once a version
 * of ws no longer keeps it, since the byte bound would then count nothing.
 */
function readAhead(ws: WebSocket): number {
  const held = (ws as unknown as { _receiver?: { _bufferedBytes?: unknown } })._receiver?._bufferedBytes;
  if (typeof held !== "number") throw new Error("ws keeps no _receiver._bufferedBytes: the received-bytes bound cannot count");
  return held;
}

/**
 * The close code ws sent for a frame it refused. ws keeps it on the error
 * under a symbol of its own, `status-code`, so this finds it by that
 * name, and answers null once a version of ws no longer keeps it there.
 */
function wsCloseCode(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const key = Object.getOwnPropertySymbols(err).find((k) => k.description === "status-code");
  const code = key === undefined ? undefined : (err as Record<symbol, unknown>)[key];
  return typeof code === "number" ? code : null;
}

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

/** Waits until every socket has closed, at most `ms`, cutting off the rest, and answers how many it cut off. */
async function allClosed(sockets: readonly LiveSocket[], ms: number): Promise<number> {
  if (sockets.length === 0) return 0;
  const closed = Promise.all(sockets.map((s) => (s.ws.readyState === s.ws.CLOSED ? Promise.resolve() : new Promise<void>((resolve) => s.ws.once("close", () => resolve())))));
  let timer: NodeJS.Timeout | undefined;
  const inTime = await Promise.race([closed.then(() => true), new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
  clearTimeout(timer);
  if (inTime) return 0;
  const late = sockets.filter((s) => s.ws.readyState !== s.ws.CLOSED);
  for (const s of late) cut(s, null);
  return late.length;
}
