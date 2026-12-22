import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

/**
 * The HTTP class of the app's connections (docs/design/m5-coediting.md,
 * section 7, Connections, D-261222-44, D-261222-185, D-261222-186): every
 * connection on the shared listener that has not been upgraded, at most
 * 64, and the JSON answers they wait to write to slow readers, at most
 * 8 MiB across the server.
 *
 * At the cap a new connection closes the connection that has waited idle
 * the longest between requests, and is itself refused at accept only when
 * none is idle, which also refuses an upgrade that has not yet sent its
 * headers: a named load answer. A connection that upgrades leaves the
 * class for the WebSockets' count, so existing WebSockets are never
 * touched.
 *
 * Image and static files stream with backpressure, and a connection's next
 * request waits for its answer, so only a JSON answer, written whole, can
 * wait in the process. Its bytes are what its socket still holds in Node,
 * read after it is written. Past 8 MiB across the server the connection
 * holding the most closes.
 */

export type ConnectionsLog = { warn(fields: Record<string, unknown>, msg: string): void };

type State = { inFlight: number; served: number; idleSince: number };

const MIB = 1024 * 1024;

export const HTTP_CONNECTIONS = 64;
export const SLOW_ANSWER_BYTES = 8 * MIB;

/** At most one line a while for refusals at the cap, so a flood of connections cannot flood the log. */
const REFUSAL_LINE_MS = 10_000;

export class HttpConnections {
  readonly cap: number;
  readonly answerCap: number;
  readonly #log: ConnectionsLog;
  readonly #now: () => number;
  readonly #open = new Map<Socket, State>();
  /** Connections writing a JSON answer, until its last byte reaches the kernel. */
  readonly #answering = new Set<Socket>();
  #refused = 0;
  #lastLine = Number.NEGATIVE_INFINITY;
  #checking = false;

  constructor(opts: { cap?: number; answerCap?: number; log: ConnectionsLog; now?: () => number }) {
    this.cap = opts.cap ?? HTTP_CONNECTIONS;
    this.answerCap = opts.answerCap ?? SLOW_ANSWER_BYTES;
    this.#log = opts.log;
    this.#now = opts.now ?? Date.now;
  }

  /** Listens on the server first, before HTTP reads a byte of a connection. */
  attach(server: Server): void {
    server.prependListener("connection", (socket: Socket) => this.#accept(socket));
    server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => this.#request(req.socket, res));
    server.prependListener("upgrade", (req: IncomingMessage) => {
      const state = this.#open.get(req.socket);
      if (state) state.inFlight++;
    });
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

  /** The connection upgraded: it leaves the HTTP class for the WebSockets' own count. */
  upgraded(socket: Socket): void {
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
      const idle = this.#longestIdle();
      if (idle) {
        this.#open.delete(idle);
        idle.destroy();
      } else {
        socket.destroy();
        this.#refusedLine();
        return;
      }
    }
    this.#open.set(socket, { inFlight: 0, served: 0, idleSince: this.#now() });
    socket.once("close", () => {
      this.#open.delete(socket);
      this.#answering.delete(socket);
    });
  }

  #request(socket: Socket, res: ServerResponse): void {
    const state = this.#open.get(socket);
    if (!state) return;
    state.inFlight++;
    res.once("close", () => {
      state.inFlight--;
      state.served++;
      state.idleSince = this.#now();
    });
  }

  /** The connection idle the longest between requests. A connection yet to send its first request is not idle. */
  #longestIdle(): Socket | null {
    let pick: Socket | null = null;
    let since = Number.POSITIVE_INFINITY;
    for (const [socket, state] of this.#open) {
      if (state.served > 0 && state.inFlight === 0 && state.idleSince < since) {
        pick = socket;
        since = state.idleSince;
      }
    }
    return pick;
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

  #refusedLine(): void {
    this.#refused++;
    const now = this.#now();
    if (now - this.#lastLine < REFUSAL_LINE_MS) return;
    this.#lastLine = now;
    this.#log.warn({ cap: "http", connections: this.#open.size, refused: this.#refused }, "server overload");
    this.#refused = 0;
  }
}
