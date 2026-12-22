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
 * Milestone 5a's first commit sends socket messages alone: the access
 * table and the subscription class come with pages opened over the socket,
 * and the member class with the reveal notice. Only this file writes to a
 * socket, sends its pings and closes it, which server/live/source.test.ts
 * holds.
 *
 * Each message is encoded from its socket's own view to a buffer outside
 * the heap, and counted against the send buffer's shares before it is
 * queued (section 7, The send buffer, D-261222-43, D-261222-182): 16 MiB a
 * socket, 24 MiB a session, 32 MiB an address and 64 MiB across the
 * server, of which every account holding floors keeps 128 KiB free up
 * front. A message past its socket's, session's or address's share closes
 * that socket `1013`. At the server's cap the socket of the account
 * furthest above its floor closes `1013`, whoever is being sent to, and the
 * overload is logged.
 */

export type MessageClass = "socket" | "subscription" | "member";

/** Each type's class. The message catalog test grows with each type a commit adds. */
export const MESSAGE_CLASSES = { welcome: "socket", pong: "socket" } as const satisfies Record<ServerMessage["t"], MessageClass>;

type ClassOf<T extends ServerMessage["t"]> = (typeof MESSAGE_CLASSES)[T];
export type SocketMessage = { [T in ServerMessage["t"]]: ClassOf<T> extends "socket" ? Extract<ServerMessage, { t: T }> : never }[ServerMessage["t"]];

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
  /** Set once a close was sent, after which nothing more is queued. */
  closing: boolean;
};

export type SendLimits = { socket: number; session: number; address: number; server: number; floor: number; floorAccounts: number };

export type OverloadLog = { warn(fields: Record<string, unknown>, msg: string): void };

/** The send buffer's counts: each socket's, session's, address's and account's queued bytes, and what the accounts hold above their floors. */
export class SendBuffers {
  readonly limits: SendLimits;
  #total = 0;
  #aboveFloors = 0;
  readonly #bySession = new Map<string, number>();
  readonly #byAddress = new Map<string, number>();
  readonly #byAccount = new Map<string, { bytes: number; outlets: Set<Outlet> }>();

  constructor(limits: Partial<SendLimits> = {}) {
    this.limits = { ...SEND_BUFFER, floorAccounts: SOCKET_CAPS.floorAccounts, ...limits };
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

  /** Whether `bytes` more would pass the socket's, its session's or its address's share. */
  pastShare(o: Outlet, bytes: number): boolean {
    const l = this.limits;
    return o.queued + bytes > l.socket || (this.#bySession.get(o.session) ?? 0) + bytes > l.session || (this.#byAddress.get(o.address) ?? 0) + bytes > l.address;
  }

  /** Whether `bytes` more to this socket would pass what the server keeps above the floors. An account inside its floor never does. */
  pastServer(o: Outlet, bytes: number): boolean {
    const held = this.#byAccount.get(o.account)?.bytes ?? 0;
    const growth = this.#above(held + bytes) - this.#above(held);
    return growth > 0 && this.#aboveFloors + growth > this.aboveFloorCap;
  }

  /** The socket holding the most of the account furthest above its floor, or null when every account is inside its own. */
  furthestAboveFloor(): Outlet | null {
    let most: { bytes: number; outlets: Set<Outlet> } | null = null;
    for (const account of this.#byAccount.values()) if (account.bytes > this.limits.floor && (most === null || account.bytes > most.bytes)) most = account;
    if (most === null) return null;
    let pick: Outlet | null = null;
    for (const o of most.outlets) if (pick === null || o.queued > pick.queued) pick = o;
    return pick;
  }

  add(o: Outlet, bytes: number): void {
    o.queued += bytes;
    this.#change(o, bytes).outlets.add(o);
  }

  /** A write's bytes reached the kernel, unless the socket's bytes already left the counts. */
  written(o: Outlet, bytes: number): void {
    if (o.settled) return;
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
export function deliver(o: Outlet, msg: SocketMessage, buffers: SendBuffers, log: OverloadLog): boolean {
  if (o.closing || o.ws.readyState !== o.ws.OPEN) return false;
  const bytes = Buffer.from(JSON.stringify(msg), "utf8");
  return queue(o, bytes, buffers, log);
}

/** Queues one encoded message, after the shares and the server's cap. Exported for the tests of the counts alone. */
export function queue(o: Outlet, bytes: Buffer, buffers: SendBuffers, log: OverloadLog): boolean {
  const size = bytes.length;
  if (buffers.pastShare(o, size)) {
    overload(o, buffers);
    return false;
  }
  while (buffers.pastServer(o, size)) {
    // With no account above its floor yet, this message alone passes the room above the floors, so its own socket pays.
    const victim = buffers.furthestAboveFloor() ?? o;
    log.warn({ cap: "queued", bytes: buffers.total, accountId: victim.account, socketId: victim.id }, "server overload");
    overload(victim, buffers);
    if (victim === o) return false;
  }
  buffers.add(o, size);
  o.ws.send(bytes, { binary: false }, () => buffers.written(o, size));
  return true;
}

/** Closes a socket for its queued bytes: they leave the counts now, and a peer that reads nothing is cut off after a moment. */
function overload(o: Outlet, buffers: SendBuffers): void {
  buffers.settle(o);
  shut(o, CLOSE.overloaded, "send buffer full");
}

/** The protocol's ping, for the heartbeat. */
export function ping(o: Outlet): void {
  if (o.closing || o.ws.readyState !== o.ws.OPEN) return;
  o.ws.ping();
}

/**
 * Closes a socket with `code`. A peer that does not answer the close in
 * `CLOSE_GRACE_MS`, as one that stopped reading cannot, is cut off, so
 * no closing socket keeps its queued bytes for ws's own 30 seconds.
 */
export function shut(o: Outlet, code: number, reason: string, graceMs: number = CLOSE_GRACE_MS): void {
  if (o.closing) return;
  o.closing = true;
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

/** Ends a socket at once, for one that never answered a ping. */
export function cut(o: Outlet): void {
  o.closing = true;
  o.ws.terminate();
}
