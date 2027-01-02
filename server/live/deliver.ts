import type { WebSocket } from "ws";
import { CLOSE, CLOSE_GRACE_MS, SEND_BUFFER, SOCKET_CAPS } from "#shared/live/limits.ts";
import type { ServerMessage } from "#shared/live/messages.ts";

/**
 * The one way anything reaches a live socket (docs/design/m5-coediting.md,
 * section 5.15, D-261222-153). Every server message is one type of
 * `ServerMessage`, and each type belongs to one class:
 *
 * - **socket** messages go to the socket alone and carry no page content,
 * - **subscription** messages go only to a socket whose access table holds
 *   the page, and only for the documents it reads,
 * - **member** messages are built from a projection under the member's
 *   scope after commit.
 *
 * Milestone 5a's second commit adds the subscription class with pages
 * opened over the socket, and the reveal notice will add the member class.
 * `closed` is a subscription message, sent once its subscription has gone,
 * and the socket's own for an open that never made one. Only this file writes to a
 * socket and sends its pings, which server/live/source.test.ts holds. It
 * closes every socket too, but for the ends socket.ts makes of a socket
 * ws is already closing for a frame it refused, and of an upgrade the
 * checks never admitted, which carry nothing.
 *
 * Each message is encoded from its socket's own view to a buffer outside
 * the heap, and counted against the send buffer's shares before it is
 * queued, its bytes and the fixed cost each queued message holds beside
 * them (section 7, The send buffer, D-261222-43, D-261222-182,
 * D-261223-121): 8 MiB a socket, 10 MiB a session, 12 MiB an address and
 * 64 MiB across the server, of which every account holding floors keeps
 * 128 KiB free up front. Past a socket's, session's or address's share, the socket holding
 * the most inside that share closes `1013`, never one whose account is
 * inside its floor, and the one being sent to only when no other can
 * (D-261223-116). At the server's cap the socket of the account furthest
 * above its floor closes `1013`, whoever is being sent to, and the
 * overload is logged. An overloaded socket is ended at once, since its
 * close frame would wait behind the bytes its peer does not read, so its
 * bytes leave the counts as they leave the process (D-261223-109).
 */

export type MessageClass = "socket" | "subscription" | "member";

/** Each type's class. The message catalog test grows with each type a commit adds. */
export const MESSAGE_CLASSES = {
  welcome: "socket",
  pong: "socket",
  opened: "subscription",
  update: "subscription",
  mode: "subscription",
  reset: "subscription",
  closed: "subscription",
  stored: "subscription",
  unstored: "subscription",
  accepted: "subscription",
  refused: "subscription",
} as const satisfies Record<
  ServerMessage["t"],
  MessageClass
>;

type ClassOf<T extends ServerMessage["t"]> = (typeof MESSAGE_CLASSES)[T];
export type SocketMessage = { [T in ServerMessage["t"]]: ClassOf<T> extends "socket" ? Extract<ServerMessage, { t: T }> : never }[ServerMessage["t"]];
export type SubscriptionMessage = { [T in ServerMessage["t"]]: ClassOf<T> extends "subscription" ? Extract<ServerMessage, { t: T }> : never }[ServerMessage["t"]];

/** What a subscription message needs of its socket: the access table, each open page with the secrets its viewer reads. */
export type Subscriber = Outlet & { readonly pages: ReadonlyMap<string, { readonly secrets: readonly string[] }> };

/** What delivery needs of a live socket. */
export type Outlet = {
  readonly id: string;
  readonly account: string;
  readonly session: string;
  readonly address: string;
  readonly ws: WebSocket;
  /** Bytes handed to the socket and not yet written to the kernel. */
  queued: number;
  /** Once true, the socket's bytes have left the counts, at its close or its overload, and later write callbacks change nothing. */
  settled: boolean;
  /** Set once a close was sent or the socket was ended, after which nothing more is queued. */
  closing: boolean;
  /** The code the server closed the socket with, the first one it chose, or null while it chose none. */
  closedWith: number | null;
};

/** Which share a message would pass. */
export type Share = "socket" | "session" | "address";

export type SendLimits = { socket: number; session: number; address: number; server: number; floor: number; perMessage: number; floorAccounts: number };

export type OverloadLog = { warn(fields: Record<string, unknown>, msg: string): void };

/** The send buffer's counts: each socket's, session's, address's and account's queued bytes, and what the accounts hold above their floors. */
export class SendBuffers {
  readonly limits: SendLimits;
  #total = 0;
  #aboveFloors = 0;
  readonly #bySession = new Map<string, number>();
  readonly #byAddress = new Map<string, number>();
  readonly #sessionOutlets = new Map<string, Set<Outlet>>();
  readonly #addressOutlets = new Map<string, Set<Outlet>>();
  readonly #byAccount = new Map<string, { bytes: number; outlets: Set<Outlet> }>();
  /** When each socket's queue last moved: its first byte after it was empty, or its last write to the kernel. */
  readonly #moved = new WeakMap<Outlet, number>();
  readonly #now: () => number;

  constructor(limits: Partial<SendLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...SEND_BUFFER, floorAccounts: SOCKET_CAPS.floorAccounts, ...limits };
    this.#now = now;
  }

  /** Every queued byte across the server. */
  get total(): number {
    return this.#total;
  }

  /** What the server's cap leaves above every account's floor, kept free up front. */
  get aboveFloorCap(): number {
    return this.limits.server - this.limits.floor * this.limits.floorAccounts;
  }

  get aboveFloors(): number {
    return this.#aboveFloors;
  }

  /** The share `bytes` more to this socket would pass, the narrowest first, or null. */
  pastShare(o: Outlet, bytes: number): Share | null {
    const l = this.limits;
    if (o.queued + bytes > l.socket) return "socket";
    if ((this.#bySession.get(o.session) ?? 0) + bytes > l.session) return "session";
    if ((this.#byAddress.get(o.address) ?? 0) + bytes > l.address) return "address";
    return null;
  }

  /**
   * The socket inside `o`'s share whose queue has not moved for longest,
   * of those whose account is above its floor and that hold bytes, the one
   * holding the most on a tie, and another than `o` after that, so the
   * message goes, or null when no such socket is inside it. The queue that
   * stopped moving is the browser that stopped reading, where the largest
   * can be an honest tab partway through a large `opened` (M5A1-FABLE-22).
   * An empty queue frees nothing, however long ago it last moved, so it
   * never pays, `o`'s own included: with nothing else to free, `queue()`
   * closes `o` (ROOMS-ASTRA-03).
   */
  stalledInShare(o: Outlet, share: Share): Outlet | null {
    const holders = share === "socket" ? [o] : (share === "session" ? this.#sessionOutlets.get(o.session) : this.#addressOutlets.get(o.address)) ?? [];
    let pick: Outlet | null = null;
    for (const h of holders) {
      if ((this.#byAccount.get(h.account)?.bytes ?? 0) <= this.limits.floor) continue;
      if (h.queued === 0) continue;
      if (pick === null || this.#staler(h, pick, o)) pick = h;
    }
    return pick;
  }

  /** Whether `bytes` more to this socket would pass what the server keeps above the floors. An account inside its floor never does. */
  pastServer(o: Outlet, bytes: number): boolean {
    const held = this.#byAccount.get(o.account)?.bytes ?? 0;
    const growth = this.#above(held + bytes) - this.#above(held);
    return growth > 0 && this.#aboveFloors + growth > this.aboveFloorCap;
  }

  /**
   * Of the account furthest above its floor, the socket whose queue has not
   * moved for longest, the one holding the most on a tie, or null when every
   * account is inside its own.
   */
  furthestAboveFloor(): Outlet | null {
    let most: { bytes: number; outlets: Set<Outlet> } | null = null;
    for (const account of this.#byAccount.values()) if (account.bytes > this.limits.floor && (most === null || account.bytes > most.bytes)) most = account;
    if (most === null) return null;
    let pick: Outlet | null = null;
    for (const o of most.outlets) if (o.queued > 0 && (pick === null || this.#staler(o, pick, null))) pick = o;
    return pick;
  }

  /** Whether `a` goes before `b`: its queue moved longer ago, or as long ago and it holds more, or as much and `b` is `o`. */
  #staler(a: Outlet, b: Outlet, o: Outlet | null): boolean {
    const [ma, mb] = [this.#moved.get(a) ?? Infinity, this.#moved.get(b) ?? Infinity];
    if (ma !== mb) return ma < mb;
    if (a.queued !== b.queued) return a.queued > b.queued;
    return b === o;
  }

  add(o: Outlet, bytes: number): void {
    if (o.queued === 0) this.#moved.set(o, this.#now());
    o.queued += bytes;
    this.#change(o, bytes).outlets.add(o);
    addTo(this.#sessionOutlets, o.session, o);
    addTo(this.#addressOutlets, o.address, o);
  }

  /** A write's bytes reached the kernel, unless the socket's bytes already left the counts. */
  written(o: Outlet, bytes: number): void {
    if (o.settled) return;
    this.#moved.set(o, this.#now());
    o.queued -= bytes;
    this.#change(o, -bytes);
  }

  /** The socket is gone or going: every byte it still holds leaves the counts. */
  settle(o: Outlet): void {
    if (o.settled) return;
    const account = this.#change(o, -o.queued);
    o.queued = 0;
    o.settled = true;
    account.outlets.delete(o);
    removeFrom(this.#sessionOutlets, o.session, o);
    removeFrom(this.#addressOutlets, o.address, o);
    if (account.outlets.size === 0 && account.bytes === 0) this.#byAccount.delete(o.account);
  }

  #above(bytes: number): number {
    return Math.max(0, bytes - this.limits.floor);
  }

  /** Moves every count by `bytes`, and answers the account's entry, which lasts while it holds bytes or a socket. */
  #change(o: Outlet, bytes: number): { bytes: number; outlets: Set<Outlet> } {
    let account = this.#byAccount.get(o.account);
    if (!account) this.#byAccount.set(o.account, (account = { bytes: 0, outlets: new Set() }));
    if (bytes === 0) return account;
    this.#total += bytes;
    bump(this.#bySession, o.session, bytes);
    bump(this.#byAddress, o.address, bytes);
    this.#aboveFloors += this.#above(account.bytes + bytes) - this.#above(account.bytes);
    account.bytes += bytes;
    return account;
  }
}

function addTo(map: Map<string, Set<Outlet>>, key: string, o: Outlet): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(o);
}

function removeFrom(map: Map<string, Set<Outlet>>, key: string, o: Outlet): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(o);
  if (set.size === 0) map.delete(key);
}

function bump(map: Map<string, number>, key: string, by: number): void {
  const next = (map.get(key) ?? 0) + by;
  if (next === 0) map.delete(key);
  else map.set(key, next);
}

/**
 * Sends a socket message to its socket. False when nothing was queued: the
 * socket is closing, or the message closed it, or the account it goes to,
 * `1013`.
 */
export function deliver(o: Outlet, msg: SocketMessage, buffers: SendBuffers, log: OverloadLog, written?: () => void): boolean {
  if (o.closing || o.ws.readyState !== o.ws.OPEN) return false;
  const bytes = Buffer.from(JSON.stringify(msg), "utf8");
  return queue(o, bytes, buffers, log, written);
}

/**
 * Sends a subscription message, which must concern a page the socket's
 * access table holds and name only secrets its viewer reads there, so a
 * message built for the wrong socket or before a recheck applied fails
 * here and never leaves (section 5.15). A `closed` goes once its
 * subscription has gone, and carries nothing of the page, and an
 * `update`'s removals name secrets the viewer read until then.
 */
export function deliverPage(o: Subscriber, msg: SubscriptionMessage, buffers: SendBuffers, log: OverloadLog): boolean {
  if (msg.t !== "closed") {
    const sub = o.pages.get(msg.page);
    if (!sub) throw new Error(`${msg.t} for a page the socket does not hold`);
    const reads = new Set(sub.secrets);
    for (const id of secretsNamed(msg)) if (!reads.has(id)) throw new Error(`${msg.t} names a secret the subscription does not read`);
  }
  if (o.closing || o.ws.readyState !== o.ws.OPEN) return false;
  return queue(o, Buffer.from(JSON.stringify(msg), "utf8"), buffers, log);
}

/** The secrets a subscription message names. A switch with no default, so the compiler asks for each new type. */
function secretsNamed(msg: Exclude<SubscriptionMessage, { t: "closed" }>): string[] {
  const secrets = (docs: Iterable<string>) => [...docs].filter((doc) => doc !== "body");
  switch (msg.t) {
    case "opened":
      return msg.secrets.map((x) => x.id);
    case "update":
      return [...secrets((msg.parts ?? []).map((x) => x.doc)), ...(msg.secrets?.add ?? []).map((x) => x.id), ...(msg.secrets?.order ?? []), ...Object.keys(msg.secrets?.anchors ?? {}), ...secrets(Object.keys(msg.unseen ?? {}))];
    case "accepted":
      return secrets(Object.keys(msg.blocks ?? {}));
    case "reset":
    case "unstored":
      return secrets([msg.doc]);
    case "stored":
      return secrets(Object.keys(msg.docs));
    case "mode":
      return [];
    case "refused":
      // It names back the edit's own document, and a secret its subscription does not read answers as one the page never held.
      return [];
  }
}

/** Queues one encoded message, after the shares and the server's cap. Exported for the tests of the counts alone. */
export function queue(o: Outlet, bytes: Buffer, buffers: SendBuffers, log: OverloadLog, written?: () => void): boolean {
  const size = bytes.length + buffers.limits.perMessage;
  for (let share = buffers.pastShare(o, size); share !== null; share = buffers.pastShare(o, size)) {
    // In the share, the socket above its floor whose queue has not moved for longest pays, so one stalled reader loses
    // its own socket and not the one being sent to. A message past a share alone, or with nothing in it to free, closes
    // its own socket.
    const victim = buffers.stalledInShare(o, share) ?? o;
    overload(victim, buffers);
    if (victim === o) return false;
  }
  while (buffers.pastServer(o, size)) {
    // With no account above its floor yet, this message alone passes the room above the floors, so its own socket pays.
    const victim = buffers.furthestAboveFloor() ?? o;
    log.warn({ cap: "queued", bytes: buffers.total, accountId: victim.account, socketId: victim.id }, "server overload");
    overload(victim, buffers);
    if (victim === o) return false;
  }
  buffers.add(o, size);
  o.ws.send(bytes, { binary: false }, () => {
    buffers.written(o, size);
    written?.();
  });
  return true;
}

/** Ends a socket for its queued bytes at once: they leave the process with it, and the counts now. */
function overload(o: Outlet, buffers: SendBuffers): void {
  cut(o, CLOSE.overloaded);
  buffers.settle(o);
}

/**
 * Answers a peer's pings one answer at a time, and always its latest ping
 * (RFC 6455, section 5.5.3, D-261223-123). A ping that comes while an
 * answer is on its way waits, in place of any that waited before it, and
 * is answered once that answer is written. So a peer that pings and never
 * reads holds one answer and one waiting ping, and the last ping of a
 * burst still gets its answer, without which a client waiting for its
 * newest ping would read the line as dead.
 */
export class LatestAnswer<T> {
  readonly #send: (ping: T, written: () => void) => boolean;
  #out = false;
  #waiting: { ping: T } | null = null;

  /** `send` queues the answer to `ping`, calls `written` once it is written or the socket is gone, and says whether it queued it. */
  constructor(send: (ping: T, written: () => void) => boolean) {
    this.#send = send;
  }

  answer(ping: T): void {
    if (this.#out) this.#waiting = { ping };
    else this.#go(ping);
  }

  #go(ping: T): void {
    this.#out = true;
    const queued = this.#send(ping, () => {
      this.#out = false;
      const next = this.#waiting;
      this.#waiting = null;
      if (next !== null) this.#go(next.ping);
    });
    if (!queued) {
      this.#out = false;
      this.#waiting = null;
    }
  }
}

/** The protocol's answer to the peer's own ping, echoing its payload. `written` is called once it is written, or the socket is gone. */
export function pong(o: Outlet, data: Buffer, written: () => void): boolean {
  if (o.closing || o.ws.readyState !== o.ws.OPEN) return false;
  o.ws.pong(data, undefined, () => written());
  return true;
}

/** The protocol's ping, for the heartbeat, with the payload its pong must echo. */
export function ping(o: Outlet, data: Buffer): void {
  if (o.closing || o.ws.readyState !== o.ws.OPEN) return;
  o.ws.ping(data);
}

/**
 * Closes a socket with `code`. A peer that does not answer the close in
 * `CLOSE_GRACE_MS`, as one that stopped reading cannot, is cut off, so
 * no closing socket keeps its queued bytes for ws's own 30 seconds. Its
 * bytes stay counted until ws lets them go, at each write's end or at the
 * close.
 */
export function shut(o: Outlet, code: number, reason: string, graceMs: number = CLOSE_GRACE_MS): void {
  if (o.closing) return;
  o.closing = true;
  o.closedWith ??= code;
  const ws = o.ws;
  if (ws.readyState === ws.CLOSED) return;
  try {
    ws.close(code, reason);
  } catch {
    ws.terminate();
    return;
  }
  const timer = setTimeout(() => {
    if (ws.readyState !== ws.CLOSED) ws.terminate();
  }, graceMs);
  timer.unref();
  ws.once("close", () => clearTimeout(timer));
}

/** Ends a socket at once, with no close frame, keeping `code` as the server's choice unless it chose one before. */
export function cut(o: Outlet, code: number | null): void {
  o.closing = true;
  if (code !== null) o.closedWith ??= code;
  o.ws.terminate();
}
