import assert from "node:assert/strict";
import { before, test } from "node:test";
import { DEFAULT_LOOK, type Account } from "#shared/accounts.ts";
import { CLIENT_REQUEST_MS } from "#shared/live/limits.ts";
import { pageSession, SESSION_LOOKUP_MS } from "../lib/pageSession.ts";
import { loadSession, signedIn, signedOut } from "../lib/session.ts";
import { connectLive } from "./connection.ts";
import { FakeClock, FakeEnv, FakeSocket, settle } from "./testing.ts";

/**
 * The live connection with the real `pageSession()`, whose lookup the
 * page's screens share (M5A1-ASTRA-13, H-M5A1-08): a lookup that never
 * answers is given up by the socket after 8 seconds and ended by
 * `pageSession()` after 20, and a later try asks afresh and opens.
 */

const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };
const CONFIG = { signup: "invite", email: false, turnstileSiteKey: null } as const;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

before(async () => {
  globalThis.fetch = ((input: RequestInfo | URL) => Promise.resolve(String(input) === "/api/config" ? json(CONFIG) : json({ error: "no_session" }, 401))) as typeof fetch;
  await loadSession();
  signedOut();
  signedIn(BREE);
});

test("a session lookup that never answers is ended at 20 seconds, and the socket's next try asks afresh and opens", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let asks = 0;
  let aborted = 0;
  let tries = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), "/api/account");
    asks++;
    if (asks > 1) return Promise.resolve(json({ account: BREE, sessionId: "s1" }));
    const signal = init?.signal;
    assert.ok(signal, "the lookup carries a signal");
    // A request that never answers ends only by its signal, as a browser's does.
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted++;
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const connection = connectLive({
    url: "wss://hoard.example.com/api/campaigns/c/live",
    session: () => {
      tries++;
      return pageSession();
    },
    recheck: async () => true,
    ask: async () => ({ status: 204, error: null, cap: null }),
    onState: () => undefined,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    clock,
    random: () => 0.5,
    env: new FakeEnv(),
  });
  // The connection's clock and the lookup's timer move on together.
  const advance = async (ms: number) => {
    clock.advance(ms);
    t.mock.timers.tick(ms);
    await settle();
  };
  try {
    await settle();
    await advance(CLIENT_REQUEST_MS);
    assert.equal(sockets.length, 0, "the socket gave up waiting after 8 seconds");
    for (let at = CLIENT_REQUEST_MS; at < SESSION_LOOKUP_MS - 1_000; at += 1_000) await advance(1_000);
    await advance(999);
    assert.ok(tries > 1, `${tries} tries waited on the lookup`);
    assert.equal(asks, 1, "every try before the 20 seconds shares the one lookup");
    assert.equal(aborted, 0);
    assert.equal(sockets.length, 0);
    for (let i = 0; i < 120 && sockets.length === 0; i++) await advance(1_000);
    assert.equal(aborted, 1, "the lookup was ended, not left out");
    assert.equal(asks, 2, "a later try asked afresh");
    assert.equal(sockets.length, 1, "and opened its socket");
  } finally {
    connection.dispose();
  }
});
