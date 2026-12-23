import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import ipaddr from "ipaddr.js";

/**
 * The HTTP class of the app's connections (docs/design/m5-coediting.md,
 * section 7, Connections, D-261222-44, D-261222-185, D-261222-186,
 * D-261223-104 to 106): every connection on the shared listener that has
 * not been upgraded, at most 64, and the JSON answers they wait to write
 * to slow readers, at most 8 MiB across the server.
 *
 * At the cap a new connection closes one connection, the first this order
 * finds: the one idle the longest between requests, the oldest that has
 * not finished its first request's headers in 5 seconds, the oldest request
 * of the address holding the most, at any age, when it holds 2 or more,
 * and, when every address holds one, the oldest request past 5 seconds.
 * Else the new connection is refused at accept, which also refuses an
 * upgrade that has not yet sent its headers: a named load answer. So a
 * few addresses cannot hold every slot however they time their requests,
 * and only as many addresses as slots can. For this rule an IPv6 address
 * counts by its /56, as one home line is given, and the connections with
 * no request yet count as one address. A connection that upgrades leaves
 * the class for the WebSockets' count, so existing WebSockets are never
 * touched, and one that has not become a socket 15 seconds after its
 * upgrade began is cut.
 *
 * An answer with bytes waiting that moved less than 32 KiB in 30 seconds
 * closes, so a reader that takes a byte now and then holds no slot. A
 * request sent before the previous one's answer was out waits for it in
 * the first hook, its route not yet started (`turn()`), since a client
 * that has the answer whole may send its next request a moment before the
 * answer's stream knows it is done. A second such request never reaches a
 * route, and its connection closes once the waiting one's answer is out.
 * A request whose connection is gone, the waiting one's too, never
 * reaches one: `drops()` tells the first hook.
 *
 * Image and static files stream with backpressure, and a connection's next
 * request waits for its answer, so only a JSON answer, written whole, can
 * wait in the process. Its bytes are what its socket still holds in Node,
 * read after it is written. Past 8 MiB across the server the connection
 * holding the most closes.
 */

export type ConnectionsLog = { warn(fields: Record<string, unknown>, msg: string): void };

type State = {
  accepted: number;
  /** A request or an upgrade in flight: a connection takes one at a time. */
  busy: boolean;
  served: number;
  idleSince: number;
  /** The address of the request in flight, as the rule at the cap counts it, and when its headers were whole. */
  address: string;
  askedAt: number;
  /** A second request came before the answer in flight was out: the connection closes once the waiting one's is. */
  closing: boolean;
  /** The one request that came before the answer in flight was out, waiting to start once it is. */
  early: { req: IncomingMessage; res: ServerResponse; start: () => void } | null;
  /** What the answer had moved when its speed was last marked, while bytes wait. */
  mark: { at: number; flushed: number } | null;
  /** Cuts an upgrade that has not become a socket in time, or whose client ended its side. */
  upgradeTimer: NodeJS.Timeout | null;
  upgradeEnded: (() => void) | null;
};

const MIB = 1024 * 1024;

export const HTTP_CONNECTIONS = 64;
export const SLOW_ANSWER_BYTES = 8 * MIB;
/** How long a request may wait before the rule at the cap may close it for being old, and a connection may take to send its first request's headers. */
export const PATIENCE_MS = 5_000;
/** An answer with bytes waiting moves at least this much in each window, or its connection closes. */
export const SPEED_FLOOR_BYTES = 32 * 1024;
export const SPEED_WINDOW_MS = 30_000;
/** How long an upgrade may take to become a socket. Its checks take two reads of the database, so this is far past an honest one. */
export const UPGRADE_MS = 15_000;

/** The connections that have not sent a whole request, counted as one address by the rule at the cap. */
const NO_REQUEST = "(no request)";

/** At most one line a while for refusals at the cap, so a flood of connections cannot flood the log. */
const REFUSAL_LINE_MS = 10_000;

/**
 * The address as the rule at the cap counts it: IPv4 as it is, IPv6 by its
 * /56, wider than the limiter's /64, since a home line is often given a
 * /56 and could otherwise bring 256 addresses.
 */
export function lineOf(ip: string): string {
  if (!ipaddr.isValid(ip)) return ip;
  const addr = ipaddr.process(ip);
  if (addr instanceof ipaddr.IPv4) return addr.toString();
  const [a, b, c, d] = addr.parts as [number, number, number, number];
  return `${a.toString(16)}:${b.toString(16)}:${c.toString(16)}:${(d & 0xff00).toString(16)}::/56`;
}

/** The fields of a socket's libuv handle that say what left the process: what was handed to libuv, and what libuv still holds. */
type WriteHandle = { bytesWritten?: unknown; writeQueueSize?: unknown };

/**
 * What of a connection's answers has reached the kernel. The socket's own
 * `bytesWritten - writableLength` moves only when a whole write is done,
 * and a JSON answer is one write, so it would read 0 for a reader taking a
 * large answer steadily (M5A1-OPUS-18). The handle is Node's own, the one
 * its socket timeout reads, and not public: `server/live/connections.test.ts`
 * fails if a Node release drops either field, and the socket's count stands
 * in until then.
 */
export function flushedOf(socket: Socket): number {
  const handle = (socket as unknown as { _handle?: WriteHandle | null })._handle;
  if (handle && typeof handle.bytesWritten === "number" && typeof handle.writeQueueSize === "number") return handle.bytesWritten - handle.writeQueueSize;
  return socket.bytesWritten - socket.writableLength;
}

export class HttpConnections {
  readonly cap: number;
  readonly answerCap: number;
  readonly #patienceMs: number;
  readonly #speedWindowMs: number;
  readonly #upgradeMs: number;
  readonly #addressOf: (req: IncomingMessage) => string;
  readonly #log: ConnectionsLog;
  readonly #now: () => number;
  readonly #open = new Map<Socket, State>();
  /** Connections writing a JSON answer, until its last byte reaches the kernel. */
  readonly #answering = new Set<Socket>();
  /** Requests that came while another already waited for the answer in flight on their connection. */
  readonly #queued = new WeakSet<IncomingMessage>();
  /** What each early request waits for: the answer in flight, out, or its connection gone. */
  readonly #turns = new WeakMap<IncomingMessage, Promise<void>>();
  #refused = 0;
  #closedForRoom = 0;
  #lastLine = Number.NEGATIVE_INFINITY;
  #checking = false;

  constructor(opts: {
    cap?: number;
    answerCap?: number;
    patienceMs?: number;
    speedWindowMs?: number;
    upgradeMs?: number;
    /** The client's address of a request, as the limiter reads it. Unset, the connection's own. */
    addressOf?: (req: IncomingMessage) => string;
    log: ConnectionsLog;
    now?: () => number;
  }) {
    this.cap = opts.cap ?? HTTP_CONNECTIONS;
    this.answerCap = opts.answerCap ?? SLOW_ANSWER_BYTES;
    this.#patienceMs = opts.patienceMs ?? PATIENCE_MS;
    this.#speedWindowMs = opts.speedWindowMs ?? SPEED_WINDOW_MS;
    this.#upgradeMs = opts.upgradeMs ?? UPGRADE_MS;
    this.#addressOf = opts.addressOf ?? ((req) => req.socket.remoteAddress ?? "");
    this.#log = opts.log;
    this.#now = opts.now ?? Date.now;
  }

  /** Listens on the server first, before HTTP reads a byte of a connection. */
  attach(server: Server): void {
    server.prependListener("connection", (socket: Socket) => this.#accept(socket));
    server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => this.#request(req, res));
    server.prependListener("upgrade", (req: IncomingMessage) => this.#upgrade(req));
    // Six marks a window, so an answer is judged over at most 35 seconds when the window is 30.
    const speeds = setInterval(() => this.#checkSpeeds(), Math.max(1, Math.floor(this.#speedWindowMs / 6)));
    speeds.unref();
    server.once("close", () => clearInterval(speeds));
  }

  /** The connections in the HTTP class. */
  get size(): number {
    return this.#open.size;
  }

  /** Bytes of JSON answers still waiting in the process. */
  get waitingBytes(): number {
    let total = 0;
    for (const socket of this.#answering) total += socket.writableLength;
    return total;
  }

  /** What the first hook waits for before `req` may start: the answer in flight on its connection, for the one request that came before it was out. */
  turn(req: IncomingMessage): Promise<void> | undefined {
    return this.#turns.get(req);
  }

  /**
   * Whether no route should run `req`: it came while another request
   * already waited for the answer in flight on its connection, or its
   * connection is gone or ending, as after an answer that said
   * `Connection: close`, so its own answer could never go out
   * (M5A1-OPUS-28). Node still hands over requests it read in the same
   * bytes as one whose connection then closed.
   */
  drops(req: IncomingMessage): boolean {
    // An injected request has a socket of its own making, and the plugin's injected upgrade none.
    return this.#queued.has(req) || req.socket?.destroyed === true || req.socket?.writableEnded === true;
  }

  /** The connection upgraded: it leaves the HTTP class for the WebSockets' own count. */
  upgraded(socket: Socket): void {
    const state = this.#open.get(socket);
    if (state?.upgradeTimer) clearTimeout(state.upgradeTimer);
    if (state?.upgradeEnded) socket.removeListener("end", state.upgradeEnded);
    this.#open.delete(socket);
    this.#answering.delete(socket);
  }

  /** A JSON answer is being written on `res`: counted until it is wholly handed to the kernel, then the cap is checked. */
  answering(res: ServerResponse): void {
    const socket = res.socket;
    if (!socket || !this.#open.has(socket as Socket)) return;
    const s = socket as Socket;
    this.#answering.add(s);
    const done = () => this.#answering.delete(s);
    res.once("finish", done);
    res.once("close", done);
    // Read once the answer is written, when its socket holds what the reader has not taken.
    setImmediate(() => this.#checkAnswers());
  }

  #accept(socket: Socket): void {
    if (this.#open.size >= this.cap) {
      const room = this.#toClose();
      if (room) {
        this.#close(room);
      } else {
        socket.destroy();
        this.#refused++;
        this.#overloadLine();
        return;
      }
    }
    const now = this.#now();
    const state: State = { accepted: now, busy: false, served: 0, idleSince: now, address: NO_REQUEST, askedAt: now, closing: false, early: null, mark: null, upgradeTimer: null, upgradeEnded: null };
    this.#open.set(socket, state);
    socket.once("close", () => {
      if (state.upgradeTimer) clearTimeout(state.upgradeTimer);
      this.#open.delete(socket);
      this.#answering.delete(socket);
      // A request still waiting goes on to the first hook, which drops it, its connection gone.
      state.early?.start();
      state.early = null;
    });
  }

  /** Closes a connection to make room for a new one. Idle ones go quietly, and one with a request is counted for the log. */
  #close(socket: Socket): void {
    const state = this.#open.get(socket);
    if (state?.busy) {
      this.#closedForRoom++;
      this.#overloadLine();
    }
    if (state?.upgradeTimer) clearTimeout(state.upgradeTimer);
    this.#open.delete(socket);
    this.#answering.delete(socket);
    socket.destroy();
  }

  /** Marks the connection's one request at a time as begun. */
  #begin(state: State, req: IncomingMessage): void {
    state.busy = true;
    state.address = lineOf(this.#addressOf(req));
    state.askedAt = this.#now();
    state.mark = null;
  }

  /** Drops `req`, which came while the connection was busy and could not wait, and closes the connection once what it serves is out. */
  #drop(state: State, req: IncomingMessage): void {
    this.#queued.add(req);
    state.closing = true;
  }

  #request(req: IncomingMessage, res: ServerResponse): void {
    const socket = req.socket;
    const state = this.#open.get(socket);
    if (!state) return;
    if (!state.busy) {
      this.#serve(socket, state, req, res);
      return;
    }
    if (state.early !== null || state.closing) {
      this.#drop(state, req);
      return;
    }
    let start = (): void => undefined;
    this.#turns.set(req, new Promise<void>((resolve) => (start = resolve)));
    state.early = { req, res, start };
  }

  #serve(socket: Socket, state: State, req: IncomingMessage, res: ServerResponse): void {
    this.#begin(state, req);
    res.once("close", () => {
      state.busy = false;
      state.served++;
      state.idleSince = this.#now();
      state.mark = null;
      const early = state.early;
      state.early = null;
      if (early && !socket.destroyed && !socket.writableEnded) {
        this.#serve(socket, state, early.req, early.res);
        early.start();
        return;
      }
      early?.start();
      if (state.closing) socket.destroy();
    });
  }

  #upgrade(req: IncomingMessage): void {
    const socket = req.socket;
    const state = this.#open.get(socket);
    if (!state) return;
    // An upgrade never waits: a browser opens a connection of its own for a socket.
    if (state.busy) {
      this.#drop(state, req);
      return;
    }
    this.#begin(state, req);
    // Every refused upgrade's connection is closed once its answer is out,
    // and an admitted one leaves the class, so these cut only one a route
    // neither answers nor upgrades, or one its client gave up on.
    state.upgradeTimer = setTimeout(() => socket.destroy(), this.#upgradeMs);
    state.upgradeTimer.unref();
    state.upgradeEnded = () => socket.destroy();
    socket.once("end", state.upgradeEnded);
  }

  /** The connection a new one closes at the cap, in the order the class's comment gives, or null to refuse the new one. */
  #toClose(): Socket | null {
    const now = this.#now();
    let idle: Socket | null = null;
    let idleSince = Number.POSITIVE_INFINITY;
    let stalled: Socket | null = null;
    let stalledSince = Number.POSITIVE_INFINITY;
    const lines = new Map<string, { count: number; oldest: Socket; since: number }>();
    for (const [socket, state] of this.#open) {
      if (!state.busy && state.served > 0) {
        if (state.idleSince < idleSince) [idle, idleSince] = [socket, state.idleSince];
        continue;
      }
      const since = state.busy ? state.askedAt : state.accepted;
      if (!state.busy && now - since >= this.#patienceMs && since < stalledSince) [stalled, stalledSince] = [socket, since];
      const key = state.busy ? state.address : NO_REQUEST;
      const line = lines.get(key);
      if (!line) lines.set(key, { count: 1, oldest: socket, since });
      else {
        line.count++;
        if (since < line.since) [line.oldest, line.since] = [socket, since];
      }
    }
    if (idle) return idle;
    if (stalled) return stalled;
    let most: { count: number; oldest: Socket; since: number } | null = null;
    for (const line of lines.values()) if (!most || line.count > most.count || (line.count === most.count && line.since < most.since)) most = line;
    if (most && most.count >= 2) return most.oldest;
    let oldest: { oldest: Socket; since: number } | null = null;
    for (const line of lines.values()) if (now - line.since >= this.#patienceMs && (!oldest || line.since < oldest.since)) oldest = line;
    return oldest?.oldest ?? null;
  }

  /**
   * Closes each answer that moved less than the floor in a window while
   * bytes waited. Moved is what reached the kernel (`flushedOf()`), and a
   * mark starts only once bytes wait, so a route still working, or an
   * upload's body still arriving, is never judged.
   */
  #checkSpeeds(): void {
    const now = this.#now();
    let closed = 0;
    for (const [socket, state] of this.#open) {
      if (!state.busy || socket.writableLength === 0) {
        state.mark = null;
        continue;
      }
      const flushed = flushedOf(socket);
      if (!state.mark) {
        state.mark = { at: now, flushed };
        continue;
      }
      if (now - state.mark.at < this.#speedWindowMs) continue;
      if (flushed - state.mark.flushed < SPEED_FLOOR_BYTES) {
        this.#open.delete(socket);
        this.#answering.delete(socket);
        socket.destroy();
        closed++;
      } else {
        state.mark = { at: now, flushed };
      }
    }
    if (closed > 0) this.#log.warn({ cap: "speed", closed }, "slow answers closed");
  }

  #checkAnswers(): void {
    if (this.#checking) return;
    this.#checking = true;
    try {
      let total = this.waitingBytes;
      while (total > this.answerCap) {
        let most: Socket | null = null;
        for (const socket of this.#answering) if (most === null || socket.writableLength > most.writableLength) most = socket;
        if (most === null) break;
        this.#log.warn({ cap: "answers", bytes: total }, "server overload");
        total -= most.writableLength;
        this.#answering.delete(most);
        most.destroy();
      }
    } finally {
      this.#checking = false;
    }
  }

  /** The refusals and the requests closed for room at the cap, at most one line a while. */
  #overloadLine(): void {
    const now = this.#now();
    if (now - this.#lastLine < REFUSAL_LINE_MS) return;
    this.#lastLine = now;
    this.#log.warn({ cap: "http", connections: this.#open.size, refused: this.#refused, closed: this.#closedForRoom }, "server overload");
    this.#refused = 0;
    this.#closedForRoom = 0;
  }
}
