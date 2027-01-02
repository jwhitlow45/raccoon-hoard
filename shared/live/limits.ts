/**
 * The live socket's limits (docs/design/m5-coediting.md, sections 3, 5.1
 * and 7), constants as RaccoonVTT keeps its own, never settings. The
 * server enforces them, and the client follows the ones it must keep to.
 */

/** The protocol's version, which `hello` carries: a tab of another version closes `4005` and offers **Reload**. */
export const LIVE_VERSION = 1;

/** The socket's path under a campaign (section 4). */
export function livePath(campaignId: string): string {
  return `/api/campaigns/${encodeURIComponent(campaignId)}/live`;
}

/** Sockets a session, an account, an address (an IPv6 /64) and the server may hold, and the accounts that may hold floors (section 7). */
export const SOCKET_CAPS = { perSession: 8, perAccount: 32, perAddress: 16, total: 400, floorAccounts: 400 } as const;

/**
 * Whose cap refused a socket, which `429 too_many_sockets` names as `cap`:
 * the session's and the account's are the person's own tabs, the
 * address's and the server's are other people's too. The 401st account
 * holding floors is the server's.
 */
export type SocketCap = "session" | "account" | "address" | "server";

/**
 * The largest frame the server reads, ws's `maxPayload`. A larger one
 * closes the socket `1009`. An edit past one frame goes in pieces, so no
 * frame needs more: a paste of some 30 KB of text still fits one, and
 * ws's 64 buffered chunks hold it in network reads of 1,380 bytes
 * (D-261223-103, D-261225-60).
 */
export const MAX_FRAME_BYTES = 64 * 1024;

/**
 * Bytes a socket may receive since its last whole message, read-ahead
 * included, before it is cut: twice the largest frame. So fragments, and
 * pongs between them, cannot keep network reads past it (D-261223-103).
 */
export const RECEIVED_BYTES = 2 * MAX_FRAME_BYTES;

/**
 * The received bytes across the server: each socket's first 8 KiB are its
 * floor, and what the sockets hold above their floors is at most 24 MiB.
 * A network read that takes the server past it cuts the socket that read
 * it, logged `1013`. A socket keeps at most its bound and the network read
 * an unfinished frame keeps, 192 KiB, so one account's 32 sockets keep at
 * most 5.75 MiB above their floors, and no one member fills it, while 134
 * sockets of several do (D-261225-60, FABLE-9).
 */
export const RECEIVED_ACROSS = { floor: 8 * 1024, cap: 24 * 1024 * 1024 } as const;

/** How long a socket has to send `hello` after the upgrade before it closes `4002`, which the client retries. */
export const HELLO_MS = 10_000;

/** The server's protocol ping. A socket that did not answer the last one is ended at the next. */
export const SERVER_PING_MS = 30_000;

/** The client's own `ping`, and how long it waits for the `pong` before it gives up with `4000`. */
export const CLIENT_PING_MS = 25_000;
export const CLIENT_ANSWER_MS = 10_000;

/**
 * How long the client waits for `welcome`, counted from the socket's open,
 * when it sends `hello`, before it gives up with `4000`: under the
 * server's `HELLO_MS`, so a slow uplink ends in the client's retry and
 * never in the server's close.
 */
export const CLIENT_HELLO_MS = 8_000;

/**
 * How long the client waits for its socket to open, its own bound apart
 * from the welcome's, so a link that needs more than 8 seconds for DNS,
 * TLS and the upgrade's reads still connects (M5A1-FABLE-20).
 */
export const CLIENT_OPEN_MS = 20_000;

/**
 * How long the client waits for an answer to the session's lookup, the
 * recheck after `4001` and the question, each, before it reads the request
 * as unanswered: a request that never answers would otherwise hold the
 * connection still for good, with no try left to wake (M5A1-FABLE-18).
 */
export const CLIENT_REQUEST_MS = 8_000;

/**
 * When the tab asks the socket's route with a plain GET why its upgrades
 * fail, since a browser shows a refused upgrade only as `1006`: after
 * `afterFails` tries in a row that never opened, at most once in
 * `everyMs`, and once more `againMs` after a first `no_session`, since a
 * password change's new cookie may not have arrived yet.
 */
export const QUESTION = { afterFails: 2, everyMs: 60_000, againMs: 3_000 } as const;

/**
 * **Reload** in the banner after `4003` or `4005`: how long it gives the
 * page's open saves to land before it looks at what is still unsaved, and
 * how long it waits for the index, whose `200` it needs before it reloads,
 * so a server that can't be reached never replaces the page with the
 * browser's error page.
 */
export const RELOAD_SETTLE_MS = 3_000;
export const RELOAD_INDEX_MS = 8_000;
/**
 * How long a reload under way keeps the page from taking input. A page
 * still there by then, as after the browser's Stop, takes input again and
 * its **Reload** works again (M5A1-OPUS-26, M5A1-FABLE-28).
 */
export const RELOAD_STUCK_MS = 10_000;

const KIB = 1024;

/**
 * What an account may hold waiting on one campaign's executor, checked
 * once, before a task is queued, and what waits across the server, which
 * keeps a floor for every account holding floors free up front (section
 * 7, Waiting input, D-261222-23, D-261222-161). Past an account's own,
 * an `open` answers `closed` with `busy` and its retry, and a route's hold
 * `429 busy`. Past the server's, only an account above its floor is
 * refused.
 */
export const WAITING = { tasks: 200, bytes: 2 * 1024 * KIB, server: 64 * 1024 * KIB, floor: 64 * KIB } as const;

/** The seconds a `429 busy` or a `closed` with `busy` asks the caller to wait before it tries again. */
export const BUSY_RETRY_S = 2;

/** How long a socket may go on sending past its account's waiting bounds before it closes `4011`. */
export const BUSY_CLOSE_MS = 10_000;

/** A refusal this long after the socket's last one starts `BUSY_CLOSE_MS` again, since the socket stopped going on past the bounds. */
export const BUSY_GAP_MS = 5_000;

/** Pages a socket may hold open, one subscription each (section 7). One more answers `closed` with `too_many_pages`. */
export const PAGES_A_SOCKET = 4;

/**
 * The routes' holds waiting on executors (section 7, D-261222-180,
 * D-261222-40, M5D-OPUS-66): 1,024 holds and 16 MiB across the server,
 * each charged twice its validated JSON's bytes plus 1 KiB, of which 256
 * holds and 4 MiB are kept for holds that take access from others and
 * 256 holds and 4 MiB for members' own, each only for a narrowing record
 * of at most 16 KiB charged. A hold that does not narrow leaves the queue
 * unstarted after `waitMs`.
 */
export const HOLDS = { count: 1_024, bytes: 16 * 1024 * KIB, reserveCount: 256, reserveBytes: 4 * 1024 * KIB, reserveRecord: 16 * KIB, recordBase: KIB, waitMs: 10_000 } as const;

/** How often each campaign's executor checks every socket's session, role and access (section 5.2). */
export const CHECK_MS = 60_000;

/** How long a timed check whose read failed waits before it reads once more, and closes its sockets only if that fails too (D-261224-4). */
export const CHECK_RETRY_MS = 10_000;

/**
 * Settling a COMMIT whose answer was lost (section 5.2, D-261222-133,
 * D-261223-134): how long its status is read before its backend is ended,
 * and how long in all before a status still unread or in progress counts
 * as unknown, which the caller treats as narrowing. Each read on the
 * settle's own connection, and each connect, gives up after `queryMs`.
 */
export const SETTLE = { endAfterMs: 10_000, unknownAfterMs: 20_000, queryMs: 2_000, pollMs: 100, lateFirstMs: 1_000, lateMaxMs: 60_000 } as const;

/** A rate: tokens a second and the burst, as RaccoonVTT's token buckets count them. */
export type Rate = { readonly perSec: number; readonly burst: number };

/** Every frame, counted before it is parsed. */
export const FRAME_RATE: Rate = { perSec: 100, burst: 200 };

/** `open`, `close` and `ping` together. */
export const OTHER_RATE: Rate = { perSec: 10, burst: 30 };

/**
 * Edits, each a socket and an account: 20 a second with a burst of 60, and their bytes 1 MiB a second with a burst of
 * 8 MiB, an edit in pieces counted once when it is joined, with its bytes as they are. Past either an edit answers
 * `refused` with `busy`, and three times either for 10 seconds closes `4008` (section 7, D-261222-127, D-261225-60).
 */
export const EDIT_RATE: Rate = { perSec: 20, burst: 60 };
export const EDIT_BYTES_RATE: Rate = { perSec: 1024 * 1024, burst: 8 * 1024 * 1024 };

/** How many times a rate a socket may go on sending, and for how long, before it closes `4008`. */
export const ABUSE_TIMES = 3;
export const ABUSE_MS = 10_000;

const MIB = 1024 * 1024;

/**
 * Queued outbound bytes (section 7, The send buffer, D-261222-43,
 * D-261222-182): each socket's, session's and address's share, the
 * server's cap, and each account's floor, which the cap keeps free up
 * front for every account holding floors. The shares sit under the
 * 14.125 MiB one account can reach, its own floor included, so a stalled reader
 * meets its own share before the server's cap reaches anyone else
 * (D-261223-116).
 *
 * `perMessage` is counted with each queued message's own bytes, added and
 * taken off alike: what a message holds beyond them while it waits for a
 * peer that stopped reading, its frame's header, its write request and its
 * callback. Without it a stream of small messages held about 40 times what
 * was counted (M5A1-OPUS-17, D-261223-121).
 */
export const SEND_BUFFER = { socket: 8 * MIB, session: 10 * MIB, address: 12 * MIB, server: 64 * MIB, floor: 128 * 1024, perMessage: 512 } as const;

/** How long a closing socket may take to answer before it is cut off, so a stalled peer never holds its queued bytes. */
export const CLOSE_GRACE_MS = 2_000;

/** The close codes of Appendix B. */
export const CLOSE = {
  /** The tab left the campaign or closed. */
  normal: 1000,
  /** ws's own, for a message in more than one fragment or a frame in too many network reads. */
  policy: 1008,
  /** A frame past `MAX_FRAME_BYTES`, which ws closes itself. In the log, also a socket cut past `RECEIVED_BYTES`, which the client reads as `1006`. */
  tooBig: 1009,
  /** An error inside the server. */
  internal: 1011,
  /** The server restarts. */
  restarting: 1012,
  /** The send buffer past a share, or the account furthest above its floor at the server's cap. */
  overloaded: 1013,
  /** The client's own: no pong or no `welcome` in time. */
  gaveUp: 4000,
  /** The session or the membership ended, or `hello` named another session. */
  ended: 4001,
  /** No `hello` in the server's 10 seconds. The client retries, as it does after its own `4000`. */
  noHello: 4002,
  /** A protocol violation, `hello` late excepted. */
  violation: 4003,
  /** `hello`'s version is not the server's. */
  version: 4005,
  /** A rate passed three times for 10 seconds. */
  abuse: 4008,
  /** Sending went on past the account's waiting tasks or input for 10 seconds. */
  waiting: 4011,
} as const;

/** The client's reconnect back-off: 250 ms doubling to 5 seconds, each wait within 30 percent either way, and a minute after `4011`. */
export const BACKOFF = { baseMs: 250, capMs: 5_000, busyCapMs: 60_000, jitter: 0.3 } as const;

/** The banner shows only after this long without a connection (section 8). */
export const BANNER_MS = 3_000;

/** The colors a member's name and cursor take, one by account ID (D-261222-12). */
export const MEMBER_COLORS = 8;
