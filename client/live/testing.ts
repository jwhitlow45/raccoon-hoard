import type { ConnectionEnv, SocketLike } from "./connection.ts";
import type { Clock } from "./timing.ts";

/**
 * A clock, sockets and page events the live connection's tests drive by
 * hand (client/live/connection.test.ts and its property test).
 */

export class FakeClock implements Clock {
  time = 0;
  #next = 1;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.time + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  /** The time of the next timer, or null when none waits. */
  nextAt(): number | null {
    let at: number | null = null;
    for (const t of this.#timers.values()) if (at === null || t.at < at) at = t.at;
    return at;
  }

  /** Moves time on by `ms`, firing each timer due on the way, in order. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let pick: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.#timers) if (entry[1].at <= end && (pick === null || entry[1].at < pick[1].at || (entry[1].at === pick[1].at && entry[0] < pick[0]))) pick = entry;
      if (pick === null) break;
      this.#timers.delete(pick[0]);
      this.time = Math.max(this.time, pick[1].at);
      pick[1].fn();
    }
    this.time = end;
  }
}

export class FakeSocket implements SocketLike {
  readyState = 0;
  /** Whether it ever opened, so a test can tell a refused upgrade from a socket that was lost. */
  opened = false;
  readonly url: string;
  sent: Array<Record<string, unknown>> = [];
  closedWith: number | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number): void {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
  }

  /** The server took the upgrade. */
  open(): void {
    this.readyState = 1;
    this.opened = true;
    this.onopen?.({});
  }

  /** The server sent a message. */
  message(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  /** The socket closed with `code`, by the server or the network. */
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

export class FakeEnv implements ConnectionEnv {
  wake: (() => void) | null = null;
  isOnline = true;
  online(): boolean {
    return this.isOnline;
  }
  subscribe(wake: () => void): () => void {
    this.wake = wake;
    return () => {
      this.wake = null;
    };
  }
}

/** Lets promise callbacks run, as the connection's session, recheck and question answers do. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
