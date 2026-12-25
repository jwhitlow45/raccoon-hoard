import { BACKOFF, CLIENT_ANSWER_MS, CLIENT_HELLO_MS, CLIENT_OPEN_MS, CLIENT_PING_MS, CLIENT_REQUEST_MS, CLOSE, LIVE_VERSION, QUESTION } from "#shared/live/limits.ts";
import { ServerMessageIn, type ClientMessage } from "#shared/live/messages.ts";
import { ApiError, type LiveAnswer } from "../lib/api.ts";
import { backoffDelay, realClock, Timer, type Clock } from "./timing.ts";

/**
 * A tab's live socket for the open campaign (docs/design/m5-coediting.md,
 * sections 5.1 and 8, Appendix B): one socket at a time, `hello` once it
 * opens, the tab's own ping every 25 seconds, and the server's close codes
 * deciding what comes next.
 *
 * - After a close or a lost connection it reconnects after 250 ms,
 *   doubling to 5 seconds, each wait within 30 percent either way, at once
 *   when the browser comes back online or the tab is shown again, and with
 *   the cap raised to a minute after `4011`, a wait a wake-up never cuts
 *   short. `1012`, a restart, reconnects at once.
 * - It gives up on a socket with `4000` when it does not open within 20
 *   seconds, no `welcome` comes within 8 seconds of its open, or no `pong`
 *   within 10 seconds of a ping, and reconnects. The server's `4002`, no
 *   `hello` in its 10 seconds, reconnects too.
 * - The session's lookup, the recheck and the question each get 8 seconds
 *   for their answer, after which none came, and a late one changes
 *   nothing.
 * - A session lookup that fails is asked again after the back-off. A
 *   refusal, `session_changed`, ends the connection, and so does a second
 *   `no_session` in a row, which is asked again 3 seconds after the first.
 * - A browser shows a refused upgrade only as `1006`. So after two tries in
 *   a row that never opened, the tab asks the socket's route with a plain
 *   GET before its next try, at most once a minute, and goes by the
 *   answer's code:
 *   - `not_found` ends the connection.
 *   - `no_session` asks again 3 seconds later, since a password change's
 *     new cookie may not have arrived yet, and a second in a row ends it.
 *   - `too_many_sockets` names whose cap it met, which the banner says,
 *     and the tries go on a minute apart at most.
 *   - `204`, room now, keeps trying a minute apart at most while the
 *     upgrades still fail.
 *   - Anything else, no answer included, keeps trying as before.
 *   A `welcome` starts all of this over.
 * - `4001` reads the account and the campaign again when its back-off
 *   ends, and reconnects once both answer. A refusal is asked again 3
 *   seconds later, for the same new cookie, and a second ends the
 *   connection. The screens are left as they are, so what changed shows at
 *   the next tap, as it did before sockets.
 * - While the browser is offline it opens nothing and asks nothing, and the
 *   `online` event wakes it.
 * - `4003` stops for good: live editing stopped, with **Reload**.
 * - `4005` stops reconnecting, and the banner offers **Reload**.
 *
 * Modeled on raccoon-vtt's client/state/socket.ts at commit 8f2aff5f790f,
 * written for Hoard (D-261222-129).
 */

/** The parts of a browser WebSocket used here, so tests supply their own. */
export type SocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

const CONNECTING = 0;
const OPEN = 1;

/** The page events that wake a waiting connection. */
export type ConnectionEnv = {
  /** Calls `wake` when the browser comes back online or the tab is shown, until the function it returns is called. */
  subscribe(wake: () => void): () => void;
  /** Whether the browser says it is online. A socket opened offline only fails, and the browser logs each failure. */
  online?(): boolean;
};

export function browserEnv(): ConnectionEnv {
  return {
    subscribe(wake) {
      const onVisible = () => {
        if (document.visibilityState === "visible") wake();
      };
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("online", wake);
      window.addEventListener("pageshow", wake);
      return () => {
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("online", wake);
        window.removeEventListener("pageshow", wake);
      };
    },
    online: () => navigator.onLine,
  };
}

/** The socket's address for a campaign, on the page's own origin. */
export function liveUrl(path: string, loc: { protocol: string; host: string } = location): string {
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${path}`;
}

export type Welcome = { member: string; name: string; color: number };

/** Whose cap the question said refused the tab's sockets: the person's own tabs, or other people's too. */
export type LiveFull = "tabs" | "crowd";

/**
 * Where the connection stands. `down` is when it last had none, from its
 * start or from the close, which the banner counts from, and `full` whose
 * cap refuses its sockets, once the question said so.
 */
export type LiveState =
  | { status: "connecting"; down: number; full: LiveFull | null }
  | { status: "open"; welcome: Welcome }
  | { status: "stopped" }
  | { status: "updating" }
  | { status: "ended" };

export type LiveOptions = {
  url: string;
  /** The session ID this tab holds, which `hello` names. A refusal, `session_changed`, ends the connection, and any other failure is asked again after the back-off. */
  session: () => Promise<string>;
  /** After `4001`: whether the account and the campaign both still answer. A failure to ask is no answer, and is asked again. A refusal is asked once more, 3 seconds later. `signal` ends its requests once the connection stops waiting. */
  recheck: (signal: AbortSignal) => Promise<boolean>;
  /** The question after tries that never opened: whether an upgrade would pass the server's checks now, or the code that refuses it. Throws when no answer came. `signal` ends it once the connection stops waiting. */
  ask: (signal: AbortSignal) => Promise<LiveAnswer>;
  onState: (state: LiveState) => void;
  createSocket?: (url: string) => SocketLike;
  clock?: Clock;
  random?: () => number;
  env?: ConnectionEnv;
  /** The tab's ID, made once a page load. */
  tab?: string;
  /** Each page message once the socket is open: `opened`, `update`, `mode`, `reset` and `closed`, for the page store (client/live/pageDocuments.ts). */
  onPage?: (msg: Record<string, unknown>) => void;
};

/** The messages about an open page, which go to the page store unread here. */
const PAGE_MESSAGES = new Set(["opened", "update", "mode", "reset", "closed"]);

export type LiveConnection = {
  state(): LiveState;
  /** Sends a message on the open socket after its `welcome`, and answers whether it went. */
  send(msg: ClientMessage): boolean;
  /** The tab left the campaign: closes `1000`, and nothing more happens. */
  dispose(): void;
};

export function connectLive(opts: LiveOptions): LiveConnection {
  const clock = opts.clock ?? realClock;
  const random = opts.random ?? Math.random;
  const createSocket = opts.createSocket ?? ((u: string) => new WebSocket(u) as unknown as SocketLike);
  const tab = opts.tab ?? crypto.randomUUID();
  let state: LiveState = { status: "connecting", down: clock.now(), full: null };
  let ws: SocketLike | null = null;
  let attempt = 0;
  let capMs: number = BACKOFF.capMs;
  /** A wait the server asked for (`4011`), or the few seconds before a refusal is asked again, which a wake-up must not cut short. */
  let held = false;
  /** Set by a `4001`: the account and the campaign are read again before the next socket. */
  let recheckDue = false;
  /** Each socket's own number, so the answer of a session, a recheck or a question asked for an older one is dropped. */
  let generation = 0;
  let disposed = false;
  /** Set by a first refusal of the recheck: a second ends the connection. */
  let recheckRefused = false;
  /** Tries in a row whose socket never opened, as a refused upgrade does not. An open, and so every welcome, starts it over. */
  let unopened = 0;
  /** When the question was last asked, so it is asked at most once a minute. */
  let askedAt: number | null = null;
  /** Set by a first `no_session` of the question: a second in a row ends the connection. */
  let noSession = false;
  /** Set by a first `no_session` of the session's lookup: a second in a row ends the connection. */
  let lookupRefused = false;
  /** The question asked once more after a first `no_session`, whatever the count and the minute. */
  let askAgain = false;
  let full: LiveFull | null = null;

  const reconnect = new Timer(clock);
  const answer = new Timer(clock);
  const pinger = new Timer(clock);

  const set = (next: LiveState) => {
    state = next;
    opts.onState(next);
  };
  const final = () => disposed || state.status === "stopped" || state.status === "updating" || state.status === "ended";
  const down = () => {
    if (state.status !== "connecting") set({ status: "connecting", down: clock.now(), full });
  };
  const showFull = (next: LiveFull | null) => {
    if (full === next) return;
    full = next;
    if (state.status === "connecting") set({ status: "connecting", down: state.down, full });
  };

  function detach(): SocketLike | null {
    const socket = ws;
    ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
    }
    answer.clear();
    pinger.clear();
    return socket;
  }

  function schedule(ms: number, hold = false): void {
    if (final()) return;
    held = hold;
    reconnect.set(ms, () => void connect());
  }

  function backoff(hold = false): void {
    schedule(backoffDelay(attempt++, random, capMs), hold);
  }

  /**
   * `request`'s answer, or a failure once CLIENT_REQUEST_MS passed with
   * none: a request that never answers is no answer. Its signal aborts
   * then, so the request ends and gives its connection back to the
   * page's saves (M5A1-OPUS-25). The session lookup takes no signal, as
   * the page's screens share it, and bounds itself (client/lib/pageSession.ts).
   */
  function bounded<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = new Timer(clock);
      const ends = new AbortController();
      timer.set(CLIENT_REQUEST_MS, () => {
        ends.abort();
        reject(new Error("no answer"));
      });
      request(ends.signal).then(
        (value) => {
          timer.clear();
          resolve(value);
        },
        (err: unknown) => {
          timer.clear();
          reject(err);
        },
      );
    });
  }

  async function connect(): Promise<void> {
    if (final() || ws !== null) return;
    reconnect.clear();
    held = false;
    const mine = ++generation;
    const stale = () => mine !== generation || final() || ws !== null;
    if (opts.env?.online?.() === false) {
      backoff();
      return;
    }
    if (recheckDue) {
      let both: boolean;
      try {
        both = await bounded((signal) => opts.recheck(signal));
      } catch {
        // No answer is no refusal: ask again after the next back-off.
        if (mine === generation && !final()) backoff();
        return;
      }
      if (stale()) return;
      if (!both) {
        if (recheckRefused) {
          set({ status: "ended" });
          return;
        }
        // A password change's new cookie may not have arrived yet, so only a second refusal ends it.
        recheckRefused = true;
        schedule(QUESTION.againMs, true);
        return;
      }
      recheckDue = false;
      recheckRefused = false;
    }
    let session: string;
    try {
      session = await bounded(() => opts.session());
    } catch (err) {
      if (stale()) return;
      // The tab's sign-in was taken over: nothing to say hello as. Any other failure, the network's or the server's,
      // is no answer, and is asked again.
      if (err instanceof ApiError && err.code === "session_changed") set({ status: "ended" });
      else if (err instanceof ApiError && err.code === "no_session") refusedLookup();
      else backoff();
      return;
    }
    if (stale()) return;
    lookupRefused = false;
    if (askAgain || (unopened >= QUESTION.afterFails && (askedAt === null || clock.now() - askedAt >= QUESTION.everyMs))) {
      askAgain = false;
      askedAt = clock.now();
      let reply: LiveAnswer | null;
      try {
        reply = await bounded((signal) => opts.ask(signal));
      } catch {
        reply = null;
      }
      if (stale()) return;
      if (reply !== null && !heard(reply)) return;
    }
    let socket: SocketLike;
    try {
      socket = createSocket(opts.url);
    } catch {
      backoff();
      return;
    }
    ws = socket;
    let opened = false;
    socket.onopen = () => {
      if (ws !== socket) return;
      opened = true;
      unopened = 0;
      socket.send(JSON.stringify({ t: "hello", v: LIVE_VERSION, session, tab }));
      // From the open, when `hello` goes, so the welcome comes within the server's 10 seconds for it.
      answer.set(CLIENT_HELLO_MS, () => giveUp("no welcome"));
    };
    socket.onmessage = (ev) => {
      if (ws !== socket) return;
      receive(ev.data);
    };
    socket.onclose = (ev) => {
      if (ws !== socket) return;
      if (!opened) unopened++;
      closed(ev.code);
    };
    // A close event always follows an error.
    socket.onerror = () => undefined;
    // A socket that never opens, as behind a half-dead network, is given up
    // on too, with a bound of its own, so a slow link still opens.
    answer.set(CLIENT_OPEN_MS, () => {
      unopened++;
      giveUp("no open");
    });
  }

  /** A first `no_session` from the session's lookup is asked again 3 seconds later, since a password change's new cookie may not have arrived yet, and a second in a row ends the connection. */
  function refusedLookup(): void {
    if (lookupRefused) {
      set({ status: "ended" });
      return;
    }
    lookupRefused = true;
    schedule(QUESTION.againMs, true);
  }

  /**
   * What the question's answer means, by its code: whether the try it came
   * before goes on. A code it does not know, as the limiter's own `429` or
   * an error, says nothing of the upgrade, and the tries go on as before.
   */
  function heard(reply: LiveAnswer): boolean {
    if (reply.error === "not_found") {
      set({ status: "ended" });
      return false;
    }
    if (reply.error === "no_session") {
      if (noSession) {
        set({ status: "ended" });
        return false;
      }
      noSession = true;
      askAgain = true;
      showFull(null);
      schedule(QUESTION.againMs, true);
      return false;
    }
    if (reply.error === "too_many_sockets") {
      noSession = false;
      capMs = BACKOFF.busyCapMs;
      showFull(reply.cap === "session" || reply.cap === "account" ? "tabs" : reply.cap === "address" || reply.cap === "server" ? "crowd" : null);
      return true;
    }
    if (reply.status === 204) {
      // Room now, yet the upgrades fail, as through a proxy that drops them: a try every few seconds would do no better.
      noSession = false;
      capMs = BACKOFF.busyCapMs;
      showFull(null);
    }
    return true;
  }

  function receive(data: unknown): void {
    if (typeof data !== "string") return;
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    if (state.status === "open" && typeof json === "object" && json !== null && PAGE_MESSAGES.has((json as { t?: unknown }).t as string)) {
      opts.onPage?.(json as Record<string, unknown>);
      return;
    }
    const parsed = ServerMessageIn.safeParse(json);
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.t === "welcome") {
      answer.clear();
      attempt = 0;
      capMs = BACKOFF.capMs;
      noSession = false;
      full = null;
      set({ status: "open", welcome: { member: msg.member, name: msg.name, color: msg.color } });
      pinger.set(CLIENT_PING_MS, heartbeat);
      return;
    }
    // A pong: the socket is alive. Before the welcome it is no answer to a ping of the tab's, and the welcome's wait goes on.
    if (state.status === "open") answer.clear();
  }

  function heartbeat(): void {
    sendPing();
    pinger.set(CLIENT_PING_MS, heartbeat);
  }

  function sendPing(): void {
    if (!ws || ws.readyState !== OPEN || state.status !== "open") return;
    try {
      ws.send(JSON.stringify({ t: "ping" }));
    } catch {
      return;
    }
    if (!answer.pending) answer.set(CLIENT_ANSWER_MS, () => giveUp("no pong"));
  }

  /** The socket is not trusted any more. A half-open socket may never report its close, so it is detached first. */
  function giveUp(reason: string): void {
    const socket = detach();
    try {
      socket?.close(CLOSE.gaveUp, reason);
    } catch {
      // Already closed.
    }
    down();
    backoff();
  }

  function closed(code: number): void {
    detach();
    if (disposed) return;
    switch (code) {
      case CLOSE.violation:
        set({ status: "stopped" });
        return;
      case CLOSE.version:
        set({ status: "updating" });
        return;
      case CLOSE.ended:
        down();
        recheckDue = true;
        // With the back-off, so a tab whose hello names a session the cookie no longer holds cannot spin.
        backoff();
        return;
      case CLOSE.restarting:
        attempt = 0;
        down();
        schedule(0);
        return;
      case CLOSE.waiting:
        capMs = BACKOFF.busyCapMs;
        down();
        backoff(true);
        return;
      default:
        down();
        backoff();
    }
  }

  /** Online again or shown again: try now, and start the back-off over, unless the server asked for its wait. */
  function wake(): void {
    if (final()) return;
    if (state.status === "open") {
      // A socket may be half open after a sleep: a ping finds out within 10 seconds.
      sendPing();
      return;
    }
    if (reconnect.pending && !held) {
      attempt = 0;
      void connect();
    }
  }

  const unsubscribe = opts.env?.subscribe(wake) ?? null;
  void connect();

  return {
    state: () => state,
    send(msg) {
      if (!ws || ws.readyState !== OPEN || state.status !== "open") return false;
      try {
        ws.send(JSON.stringify(msg));
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reconnect.clear();
      generation++;
      unsubscribe?.();
      const socket = detach();
      if (socket?.readyState === CONNECTING) {
        // Closed before it opens, a socket makes the browser log an error
        // for every screen left while it connects, so it closes once open.
        socket.onopen = () => socket.close(CLOSE.normal, "left");
        return;
      }
      try {
        socket?.close(CLOSE.normal, "left");
      } catch {
        // Already closed.
      }
    },
  };
}
