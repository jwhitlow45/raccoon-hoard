import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import net from "node:net";
import type pg from "pg";
import WebSocket from "ws";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { LIVE_VERSION, livePath } from "#shared/live/limits.ts";
import { loadConfig, type Config } from "../config.ts";
import { insertAccount, TEST_APP_ROLE } from "../itesting.ts";

/**
 * Live sockets for the integration tests (docs/design/m5-coediting.md,
 * section 12): real sockets against the app on a test database through
 * `ws` clients in Node. Only tests import this file, and server/fixtures
 * stays out of the image.
 */

/** The origin of the tests' apps, as PUBLIC_ORIGIN names it. */
export const ORIGIN = "https://hoard.example.com";

/** A test app's settings on `databaseUrl`: development's, the tests' app role, `ORIGIN`, and each socket's address from CF-Connecting-IP. */
export function liveConfig(databaseUrl: string, env: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: databaseUrl, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: ORIGIN, TRUST_CF_CONNECTING_IP: "1", ...env });
}

export type TestSession = { id: string; account: string; token: string; cookie: string };

/** A session for `account`, made as the owner, with its cookie as the development server names it. */
export async function insertSession(owner: pg.Pool, account: string): Promise<TestSession> {
  const id = randomUUID();
  const token = randomToken();
  await owner.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test', now() + interval '1 day')", [id, account, sha256(token)]);
  return { id, account, token, cookie: `hoard=${token}` };
}

/** An account with a session. */
export async function signedIn(owner: pg.Pool, opts: { displayName?: string } = {}): Promise<TestSession> {
  return insertSession(owner, await insertAccount(owner, opts));
}

/** A socket a test drives: every message and the close it met, as they come. */
export type TestSocket = {
  ws: WebSocket;
  /** The headers of the server's answer to the upgrade. */
  upgradeHeaders: IncomingHttpHeaders;
  messages: Array<Record<string, unknown>>;
  /** Resolves with the close code and reason once the socket closed. */
  closed: Promise<{ code: number; reason: string }>;
  /** The next message of type `t`, or a failure after `ms`. */
  next(t: string, ms?: number): Promise<Record<string, unknown>>;
  send(msg: unknown): void;
  /** Sends `open` for the page, numbered one past this socket's last open, with the documents the tab holds, and answers the number. */
  open(page: string, preview?: string, have?: Record<string, { history: string; sv: string }>): number;
  /** Sends `hello` for the session, and waits for `welcome`. */
  hello(session: TestSession, opts?: { v?: number }): Promise<Record<string, unknown>>;
  /** The tab the last `hello` named, null before one. */
  tab: string | null;
};

type OpenOpts = { cookie?: string; origin?: string | null; headers?: Record<string, string>; port: number; campaign: string; path?: string };

function url(opts: OpenOpts): string {
  return `ws://127.0.0.1:${opts.port}${opts.path ?? livePath(opts.campaign)}`;
}

function headersOf(opts: OpenOpts): Record<string, string> {
  return { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }), ...opts.headers };
}

/** Opens a socket that must be upgraded. */
export function openSocket(opts: OpenOpts): Promise<TestSocket> {
  return new Promise((resolve, reject) => {
    // ws sends its own Origin only when asked, so a missing one is truly missing.
    const ws = new WebSocket(url(opts), { headers: headersOf(opts), perMessageDeflate: false });
    const messages: Array<Record<string, unknown>> = [];
    const waiting: Array<{ t: string; resolve: (m: Record<string, unknown>) => void }> = [];
    const closed = new Promise<{ code: number; reason: string }>((done) => ws.once("close", (code, reason) => done({ code, reason: reason.toString("utf8") })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      messages.push(msg);
      const at = waiting.findIndex((w) => w.t === msg.t);
      if (at >= 0) waiting.splice(at, 1)[0]!.resolve(msg);
    });
    ws.on("error", () => undefined);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
    // Heard before `open`, which resolves the socket with them.
    let upgradeHeaders: IncomingHttpHeaders = {};
    ws.once("upgrade", (res: IncomingMessage) => (upgradeHeaders = res.headers));
    const taken = new WeakSet<object>();
    let opens = 0;
    const socket: TestSocket = {
      ws,
      get upgradeHeaders() {
        return upgradeHeaders;
      },
      messages,
      closed,
      next(t, ms = 5_000) {
        const seen = messages.find((m) => m.t === t && !taken.has(m));
        if (seen) {
          taken.add(seen);
          return Promise.resolve(seen);
        }
        return new Promise((done, fail) => {
          const timer = setTimeout(() => fail(new Error(`no ${t} in ${ms} ms`)), ms);
          waiting.push({
            t,
            resolve: (m) => {
              clearTimeout(timer);
              taken.add(m);
              done(m);
            },
          });
        });
      },
      send(msg) {
        ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
      },
      open(page, preview, have) {
        const o = ++opens;
        socket.send({ t: "open", page, o, ...(preview === undefined ? {} : { preview }), ...(have === undefined ? {} : { have }) });
        return o;
      },
      async hello(session, helloOpts = {}) {
        socket.tab = randomUUID();
        socket.send({ t: "hello", v: helloOpts.v ?? LIVE_VERSION, session: session.id, tab: socket.tab });
        return socket.next("welcome");
      },
      tab: null,
    };
    ws.once("open", () => resolve(socket));
  });
}

/**
 * An upgrade the server must refuse: its HTTP status and the body's
 * `error`, once the server has closed the refused connection, which it
 * must do within a moment.
 */
export async function refusedUpgrade(opts: OpenOpts): Promise<{ status: number; error: string | null; cap?: string }> {
  const { status, body } = await refusedUpgradeWhole(opts);
  try {
    const parsed = JSON.parse(body) as { error?: string; cap?: string };
    return { status, error: parsed.error ?? null, ...(parsed.cap === undefined ? {} : { cap: parsed.cap }) };
  } catch {
    return { status, error: null };
  }
}

/**
 * An upgrade the server must refuse, whole: its status, its headers and
 * its body as sent, once the server has closed the refused connection,
 * which it must do within a moment.
 */
export function refusedUpgradeWhole(opts: OpenOpts): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url(opts), { headers: headersOf(opts), perMessageDeflate: false });
    ws.on("error", () => undefined);
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("the upgrade was not refused"));
    });
    ws.once("unexpected-response", (_req, res: IncomingMessage) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      const socket = res.socket;
      const closed = socket.destroyed ? Promise.resolve(true) : new Promise<boolean>((done) => socket.once("close", () => done(true)));
      const late = new Promise<boolean>((done) => setTimeout(() => done(false), 2_000));
      res.on("end", () => {
        void Promise.race([closed, late]).then((inTime) => {
          if (inTime) resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
          else {
            socket.destroy();
            reject(new Error(`the server left a refused upgrade's connection open (${res.statusCode} ${body})`));
          }
        });
      });
      res.on("error", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: "" }));
    });
  });
}

/** An upgrade written by hand on a raw connection, by a client that answers nothing it is sent. */
export type RawUpgrade = {
  socket: net.Socket;
  /** The answer's status, or 0 when the connection closed before one. */
  status: Promise<number>;
  closed: Promise<void>;
  isClosed(): boolean;
};

/** Sends an upgrade to `target`, a path with any query, which may be one no client library would send. */
export async function rawUpgrade(port: number, target: string, opts: { method?: string; cookie?: string; origin?: string | null; headers?: Record<string, string> } = {}): Promise<RawUpgrade> {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => undefined);
  let isClosed = false;
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      isClosed = true;
      resolve();
    }),
  );
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    void closed.then(() => reject(new Error("closed before it connected")));
  });
  const headers: Record<string, string> = {
    host: `127.0.0.1:${port}`,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": randomBytes(16).toString("base64"),
    ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...opts.headers,
  };
  const status = new Promise<number>((resolve) => {
    let seen = "";
    const onData = (b: Buffer) => {
      seen += b.toString("latin1");
      const line = /^HTTP\/1\.1 (\d{3})/.exec(seen);
      if (line) {
        socket.off("data", onData);
        resolve(Number(line[1]));
      }
    };
    socket.on("data", onData);
    void closed.then(() => resolve(0));
  });
  socket.write(`${opts.method ?? "GET"} ${target} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
  return { socket, status, closed, isClosed: () => isClosed };
}

/** Waits until `check` holds, or fails after `ms`. */
export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * The tab's question: a plain GET of the socket's route, as a browser sends
 * it on its own site, with no Origin unless one is given, answering its
 * status and its body's JSON, or null for none.
 */
export async function question(opts: OpenOpts & { method?: "GET" | "HEAD" }): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const headers = { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.origin ? { origin: opts.origin } : {}), ...opts.headers };
  const res = await fetch(`http://127.0.0.1:${opts.port}${opts.path ?? livePath(opts.campaign)}`, { method: opts.method ?? "GET", headers });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>) };
}
