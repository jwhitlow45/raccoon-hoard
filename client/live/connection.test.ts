import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BACKOFF, BANNER_MS, CLIENT_ANSWER_MS, CLIENT_PING_MS, CLOSE, LIVE_VERSION } from "#shared/live/limits.ts";
import { connectLive, liveUrl, type LiveState } from "./connection.ts";
import { FakeClock, FakeEnv, FakeSocket, settle } from "./testing.ts";
import { backoffDelay } from "./timing.ts";

/**
 * The tab's live connection (docs/design/m5-coediting.md, sections 5.1 and
 * 8, Appendix B, section 12's The connection row): back-off, wake-ups,
 * each close code, the heartbeat and the banner's delay.
 */

const SESSION = "6b0c2a1e-1f7b-4d1a-9c3e-2b4f5a6c7d8e";
const TAB = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

function harness(opts: { recheck?: () => Promise<boolean>; session?: () => Promise<string>; random?: () => number } = {}) {
  const clock = new FakeClock();
  const env = new FakeEnv();
  const sockets: FakeSocket[] = [];
  const states: LiveState[] = [];
  const connection = connectLive({
    url: "wss://hoard.example.com/api/campaigns/c/live",
    session: opts.session ?? (async () => SESSION),
    recheck: opts.recheck ?? (async () => true),
    onState: (s) => states.push(s),
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    clock,
    random: opts.random ?? (() => 0.5),
    env,
    tab: TAB,
  });
  const last = () => sockets.at(-1)!;
  /** Opens the newest socket and has the server welcome it. */
  const welcome = () => {
    last().open();
    last().message({ t: "welcome", v: LIVE_VERSION, member: "m", name: "Mira", color: 3 });
  };
  return { clock, env, sockets, states, connection, last, welcome };
}

describe("the connection", () => {
  test("opens on the page's own origin and says hello with the version, the session and the tab", async () => {
    assert.equal(liveUrl("/api/campaigns/x/live", { protocol: "https:", host: "hoard.example.com" }), "wss://hoard.example.com/api/campaigns/x/live");
    assert.equal(liveUrl("/api/campaigns/x/live", { protocol: "http:", host: "localhost:5180" }), "ws://localhost:5180/api/campaigns/x/live");
    const h = harness();
    await settle();
    h.last().open();
    assert.deepEqual(h.last().sent, [{ t: "hello", v: LIVE_VERSION, session: SESSION, tab: TAB }]);
    h.last().message({ t: "welcome", v: 1, member: "m", name: "Mira", color: 3 });
    assert.deepEqual(h.connection.state(), { status: "open", welcome: { member: "m", name: "Mira", color: 3 } });
  });

  test("the back-off: 250 ms doubling to 5 seconds, within 30 percent either way, and a minute after 4011", () => {
    for (const random of [0, 0.5, 0.999999]) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const base = Math.min(BACKOFF.capMs, 250 * 2 ** attempt);
        const d = backoffDelay(attempt, () => random);
        assert.equal(d, Math.round(base * (1 + (random * 2 - 1) * 0.3)), `${attempt}: ${d}`);
      }
    }
    assert.equal(backoffDelay(20, () => 0.5, BACKOFF.busyCapMs), 60_000);
  });

  test("a lost connection reconnects after the back-off, doubling, and a welcome starts the count over", async () => {
    const h = harness();
    await settle();
    h.welcome();
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      h.last().serverClose(1006);
      const before: number = h.sockets.length;
      const start = h.clock.time;
      while (h.sockets.length === before) {
        h.clock.advance(h.clock.nextAt()! - h.clock.time);
        await settle();
      }
      waits.push(h.clock.time - start);
    }
    assert.deepEqual(waits, [250, 500, 1000, 2000, 4000]);
    h.welcome();
    h.last().serverClose(1006);
    const start = h.clock.time;
    h.clock.advance(250);
    await settle();
    assert.equal(h.clock.time - start, 250);
    assert.equal(h.sockets.length, 7);
  });

  test("online or shown again reconnects at once, but not during a wait the server asked for with 4011, whose cap is a minute", async () => {
    const h = harness({ random: () => 0.999999 });
    await settle();
    h.welcome();
    h.last().serverClose(1006);
    h.env.wake!();
    await settle();
    assert.equal(h.sockets.length, 2, "at once");
    h.welcome();
    for (let i = 0; i < 12; i++) {
      const before: number = h.sockets.length;
      const at = h.clock.time;
      h.last().serverClose(CLOSE.waiting);
      h.env.wake!();
      await settle();
      assert.equal(h.sockets.length, before, "a wake-up does not cut the wait short");
      h.clock.advance(h.clock.nextAt()! - h.clock.time);
      await settle();
      assert.equal(h.sockets.length, before + 1);
      assert.equal(h.clock.time - at, backoffDelay(i, () => 0.999999, 60_000), `wait ${i}, capped at a minute`);
      h.last().open();
    }
  });

  test("1012 reconnects at once", async () => {
    const h = harness();
    await settle();
    h.welcome();
    h.last().serverClose(CLOSE.restarting);
    h.clock.advance(0);
    await settle();
    assert.equal(h.sockets.length, 2);
  });

  test("4003 stops for good, and 4005 too, saying the page reloads", async () => {
    for (const [code, status] of [
      [CLOSE.violation, "stopped"],
      [CLOSE.version, "updating"],
    ] as const) {
      const h = harness();
      await settle();
      h.welcome();
      h.last().serverClose(code);
      h.env.wake!();
      h.clock.advance(120_000);
      await settle();
      assert.equal(h.sockets.length, 1);
      assert.equal(h.connection.state().status, status);
    }
  });

  test("4001 reads the account and the campaign again when its back-off ends, and reconnects only if both answer", async () => {
    let answer = true;
    let asked = 0;
    const h = harness({
      recheck: async () => {
        asked++;
        return answer;
      },
    });
    await settle();
    h.welcome();
    h.last().serverClose(CLOSE.ended);
    await settle();
    assert.equal(asked, 0, "nothing is asked at the close, so a screen that leaves at once asks nothing");
    h.clock.advance(1_000);
    await settle();
    assert.equal(asked, 1);
    assert.equal(h.sockets.length, 2, "both answered");
    h.welcome();
    h.last().serverClose(CLOSE.ended);
    h.connection.dispose();
    h.clock.advance(120_000);
    await settle();
    assert.equal(asked, 1, "a disposed connection asks nothing");

    const g = harness({
      recheck: async () => {
        asked++;
        return answer;
      },
    });
    await settle();
    g.welcome();
    answer = false;
    g.last().serverClose(CLOSE.ended);
    await settle();
    g.clock.advance(120_000);
    await settle();
    assert.equal(g.sockets.length, 1);
    assert.equal(g.connection.state().status, "ended");
  });

  test("4001's question that fails is no answer: it is asked again after the back-off, and a socket opens once it answers", async () => {
    let fail = true;
    let asked = 0;
    const h = harness({
      recheck: async () => {
        asked++;
        if (fail) throw new Error("offline");
        return true;
      },
    });
    await settle();
    h.welcome();
    h.last().serverClose(CLOSE.ended);
    await settle();
    h.clock.advance(1_000);
    await settle();
    assert.equal(asked, 1);
    assert.equal(h.sockets.length, 1, "no socket without an answer");
    fail = false;
    h.clock.advance(2_000);
    await settle();
    assert.equal(asked, 2);
    assert.equal(h.sockets.length, 2, "it answered, so a socket opened");
    h.welcome();
    h.last().serverClose(CLOSE.normal);
    h.clock.advance(1_000);
    await settle();
    assert.equal(asked, 2, "only a 4001 asks");
  });

  test("offline, it opens no socket and asks nothing, and the online event opens one at once", async () => {
    let asked = 0;
    const h = harness({
      recheck: async () => {
        asked++;
        return true;
      },
    });
    await settle();
    h.welcome();
    h.env.isOnline = false;
    h.last().serverClose(CLOSE.ended);
    h.clock.advance(60_000);
    await settle();
    assert.equal(h.sockets.length, 1);
    assert.equal(asked, 0);
    h.env.isOnline = true;
    h.env.wake?.();
    await settle();
    assert.equal(asked, 1);
    assert.equal(h.sockets.length, 2);
  });

  test("the heartbeat: a ping every 25 seconds, and no pong in 10 seconds gives the socket up with 4000 and reconnects", async () => {
    const h = harness();
    await settle();
    h.welcome();
    h.clock.advance(CLIENT_PING_MS);
    assert.deepEqual(h.last().sent.at(-1), { t: "ping" });
    h.last().message({ t: "pong" });
    h.clock.advance(CLIENT_PING_MS);
    assert.equal(h.last().sent.filter((m) => m.t === "ping").length, 2);
    h.clock.advance(CLIENT_ANSWER_MS);
    assert.equal(h.sockets[0]!.closedWith, CLOSE.gaveUp);
    h.clock.advance(1_000);
    await settle();
    assert.equal(h.sockets.length, 2);
  });

  test("no open within 10 seconds gives the socket up, and no welcome within 10 seconds of the open too", async () => {
    const h = harness();
    await settle();
    h.clock.advance(CLIENT_ANSWER_MS);
    assert.equal(h.sockets[0]!.closedWith, CLOSE.gaveUp, "never opened");
    h.clock.advance(h.clock.nextAt()! - h.clock.time);
    await settle();
    h.clock.advance(5_000);
    h.last().open();
    h.clock.advance(CLIENT_ANSWER_MS - 1);
    assert.equal(h.sockets[1]!.closedWith, null, "10 seconds count from the open");
    h.clock.advance(1);
    assert.equal(h.sockets[1]!.closedWith, CLOSE.gaveUp, "no welcome");
  });

  test("the banner's clock: a lost connection is down from its close, and back up at the welcome", async () => {
    const h = harness();
    await settle();
    h.welcome();
    h.clock.advance(5_000);
    h.last().serverClose(1006);
    const state = h.connection.state();
    assert.equal(state.status, "connecting");
    assert.equal(state.status === "connecting" ? state.down : null, 5_000);
    assert.equal(BANNER_MS, 3_000);
  });

  test("a refused session ends the connection, and a disposed one closes 1000 and does nothing more", async () => {
    const refused = harness({ session: async () => Promise.reject(new Error("session_changed")) });
    await settle();
    assert.equal(refused.sockets.length, 0);
    assert.equal(refused.connection.state().status, "ended");
    const h = harness();
    await settle();
    h.welcome();
    const first = h.last();
    h.connection.dispose();
    assert.equal(first.closedWith, CLOSE.normal);
    h.clock.advance(120_000);
    await settle();
    assert.equal(h.sockets.length, 1);
  });

  test("a connection disposed while its socket connects closes it once open, with no hello sent", async () => {
    const h = harness();
    await settle();
    const socket = h.last();
    h.connection.dispose();
    assert.equal(socket.closedWith, null, "a socket still connecting is not closed, which the browser would log");
    socket.open();
    assert.equal(socket.closedWith, CLOSE.normal);
    assert.deepEqual(socket.sent, []);
    h.clock.advance(120_000);
    await settle();
    assert.equal(h.sockets.length, 1);
  });

  test("an unknown message or a newer server's extra field is no reason to drop the socket", async () => {
    const h = harness();
    await settle();
    h.last().open();
    h.last().message({ t: "something-new", x: 1 });
    h.last().message({ t: "welcome", v: 1, member: "m", name: "Mira", color: 3, extra: true });
    assert.equal(h.connection.state().status, "open");
  });
});
