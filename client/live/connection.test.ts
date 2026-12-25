import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BACKOFF, BANNER_MS, CLIENT_ANSWER_MS, CLIENT_HELLO_MS, CLIENT_OPEN_MS, CLIENT_PING_MS, CLIENT_REQUEST_MS, CLOSE, LIVE_VERSION, QUESTION } from "#shared/live/limits.ts";
import { ApiError, type LiveAnswer } from "../lib/api.ts";
import { connectLive, liveUrl, type LiveState } from "./connection.ts";
import { FakeClock, FakeEnv, FakeSocket, settle } from "./testing.ts";
import { backoffDelay } from "./timing.ts";

/**
 * The tab's live connection (docs/design/m5-coediting.md, sections 5.1 and
 * 8, Appendix B, section 12's The connection row): back-off, wake-ups,
 * each close code, the heartbeat and the banner's delay, and when it stops
 * trying: the session's lookup, the question after upgrades that never
 * opened, and a refused recheck.
 */

const SESSION = "6b0c2a1e-1f7b-4d1a-9c3e-2b4f5a6c7d8e";
const TAB = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const PAGE = "3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a";

/** The question's answers. */
const ROOM: LiveAnswer = { status: 204, error: null, cap: null };
const NO_SESSION: LiveAnswer = { status: 401, error: "no_session", cap: null };
const NOT_FOUND: LiveAnswer = { status: 404, error: "not_found", cap: null };
const tooMany = (cap: string): LiveAnswer => ({ status: 429, error: "too_many_sockets", cap });

function harness(opts: { recheck?: (signal: AbortSignal) => Promise<boolean>; session?: () => Promise<string>; random?: () => number; ask?: (signal: AbortSignal) => Promise<LiveAnswer> } = {}) {
  const clock = new FakeClock();
  const env = new FakeEnv();
  const sockets: FakeSocket[] = [];
  const states: LiveState[] = [];
  const pageMessages: Array<Record<string, unknown>> = [];
  /** Each question: when it was asked, and how many sockets the tab had made by then. */
  const asked: Array<{ at: number; sockets: number }> = [];
  const connection = connectLive({
    url: "wss://hoard.example.com/api/campaigns/c/live",
    session: opts.session ?? (async () => SESSION),
    recheck: opts.recheck ?? (async () => true),
    ask: (signal) => {
      asked.push({ at: clock.time, sockets: sockets.length });
      return opts.ask ? opts.ask(signal) : Promise.resolve(ROOM);
    },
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
    onPage: (msg) => pageMessages.push(msg),
  });
  const last = () => sockets.at(-1)!;
  /** Opens the newest socket and has the server welcome it. */
  const welcome = () => {
    last().open();
    last().message({ t: "welcome", v: LIVE_VERSION, member: "m", name: "Mira", color: 3 });
  };
  /** Moves time on to the next timer and lets what it starts run. With no timer, the loops that tick would never end, so it throws. */
  const tick = async () => {
    const at = clock.nextAt();
    if (at === null) throw new Error("nothing waits");
    clock.advance(at - clock.time);
    await settle();
  };
  /** The newest socket fails as a refused upgrade does, before it opens, and the next try runs. */
  const refused = async () => {
    last().serverClose(1006);
    await tick();
  };
  /** What the banner reads of the state while it connects. */
  const full = () => {
    const s = connection.state();
    return s.status === "connecting" ? s.full : undefined;
  };
  return { clock, env, sockets, states, pageMessages, asked, connection, last, welcome, tick, refused, full };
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

  test("passes each page message to the page store once welcomed, unread, and sends the store's messages only on a welcomed socket", async () => {
    const h = harness();
    await settle();
    assert.equal(h.connection.send({ t: "close", page: PAGE }), false, "no socket yet");
    h.last().open();
    assert.equal(h.connection.send({ t: "close", page: PAGE }), false, "not welcomed yet");
    // Before the welcome a page message is no answer to anything of this socket's.
    h.last().message({ t: "opened", page: PAGE, o: 0 });
    h.last().message({ t: "welcome", v: LIVE_VERSION, member: "m", name: "Mira", color: 3 });
    const page = [
      { t: "opened", page: PAGE, o: 0, mode: "read", extra: 1 },
      { t: "update", page: PAGE, secrets: { order: [] } },
      { t: "mode", page: PAGE, mode: "edit" },
      { t: "reset", page: PAGE, doc: "body" },
      { t: "closed", page: PAGE, o: 0, why: "gone" },
    ];
    for (const m of page) h.last().message(m);
    h.last().message({ t: "pong" });
    h.last().message({ t: "unknown", page: PAGE });
    assert.deepEqual(h.pageMessages, page);
    assert.equal(h.connection.send({ t: "close", page: PAGE }), true);
    assert.deepEqual(h.last().sent.at(-1), { t: "close", page: PAGE });
    h.last().serverClose(1006);
    assert.equal(h.connection.send({ t: "close", page: PAGE }), false, "the socket closed");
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
      while (h.sockets.length === before) await h.tick();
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
    await g.tick();
    assert.equal(g.connection.state().status, "connecting", "a first refusal ends nothing");
    // A refusal is asked once more, a few seconds later.
    await g.tick();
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

  test("a socket that does not open in 20 seconds, or gets no welcome within 8 seconds of its open, is given up with 4000", async () => {
    const h = harness();
    await settle();
    h.clock.advance(CLIENT_OPEN_MS - 1);
    assert.equal(h.sockets[0]!.closedWith, null, "a slow link has its 20 seconds to open");
    h.clock.advance(1);
    assert.equal(h.sockets[0]!.closedWith, CLOSE.gaveUp, "never opened");
    await h.tick();
    assert.equal(h.sockets.length, 2);
    // A link that takes 15 seconds to open still connects: the welcome's 8 seconds count from the open.
    h.clock.advance(15_000);
    h.last().open();
    assert.deepEqual(h.last().sent.map((m) => m.t), ["hello"]);
    h.clock.advance(CLIENT_HELLO_MS - 1);
    assert.equal(h.sockets[1]!.closedWith, null);
    h.clock.advance(1);
    assert.equal(h.sockets[1]!.closedWith, CLOSE.gaveUp, "8 seconds from the open, when hello went");
    assert.ok(CLIENT_HELLO_MS < 10_000, "under the server's own 10 seconds for hello");
    await h.tick();
    h.last().open();
    h.last().message({ t: "pong" });
    h.clock.advance(CLIENT_HELLO_MS);
    assert.equal(h.sockets[2]!.closedWith, CLOSE.gaveUp, "a pong before the welcome does not stop the clock");
    await h.tick();
    h.welcome();
    h.clock.advance(CLIENT_PING_MS - 1);
    assert.equal(h.last().closedWith, null, "a welcome in time stops the clock");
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
    const refused = harness({ session: async () => Promise.reject(new ApiError(409, "session_changed", null)) });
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

describe("when it stops trying", () => {
  test("a session lookup that fails for the network, the server or anything else is asked again after the back-off, and only session_changed ends it", async () => {
    for (const failure of [new ApiError(0, "network", null), new ApiError(503, undefined, null), new TypeError("Failed to fetch")]) {
      let fail = true;
      let looked = 0;
      const h = harness({
        session: async () => {
          looked++;
          if (fail) throw failure;
          return SESSION;
        },
      });
      await settle();
      assert.equal(looked, 1);
      assert.equal(h.sockets.length, 0);
      assert.equal(h.connection.state().status, "connecting", `${failure.message} ends nothing`);
      await h.tick();
      assert.equal(looked, 2, "asked again after the back-off");
      assert.equal(h.clock.time, 250);
      fail = false;
      await h.tick();
      assert.equal(h.sockets.length, 1, "a socket once it answers");
    }
    let changed = false;
    const h = harness({
      session: async () => {
        if (changed) throw new ApiError(409, "session_changed", null);
        return SESSION;
      },
    });
    await settle();
    h.welcome();
    changed = true;
    h.last().serverClose(1006);
    await h.tick();
    assert.equal(h.connection.state().status, "ended");
    assert.equal(h.sockets.length, 1);
  });

  test("two tries in a row that never opened ask the question before the next try, one does not, and a try that opened breaks the row", async () => {
    const h = harness();
    await settle();
    await h.refused();
    assert.equal(h.sockets.length, 2);
    assert.equal(h.asked.length, 0, "one try that never opened asks nothing");
    await h.refused();
    assert.equal(h.asked.length, 1, "two in a row ask");
    assert.equal(h.asked[0]!.sockets, 2, "before the next try");
    assert.equal(h.sockets.length, 3, "204: the try goes on");

    const g = harness();
    await settle();
    await g.refused();
    g.last().open();
    g.last().serverClose(1006);
    await g.tick();
    await g.refused();
    assert.equal(g.asked.length, 0, "a socket that opened between them breaks the row");
    await g.refused();
    assert.equal(g.asked.length, 1);
  });

  test("a try given up on before it opened counts as one that never opened", async () => {
    const h = harness();
    await settle();
    h.clock.advance(CLIENT_OPEN_MS);
    await h.tick();
    h.clock.advance(CLIENT_OPEN_MS);
    await h.tick();
    assert.equal(h.asked.length, 1);
  });

  test("a no_session from the session's lookup is asked again 3 seconds later, and a second in a row ends it, while an answer between starts the count over", async () => {
    const answers: Array<"refused" | "ok"> = ["refused", "ok", "refused", "refused"];
    let looked = 0;
    const h = harness({
      session: async () => {
        looked++;
        if (answers.shift() === "refused") throw new ApiError(401, "no_session", null);
        return SESSION;
      },
    });
    await settle();
    assert.equal(looked, 1);
    assert.equal(h.connection.state().status, "connecting", "one no_session ends nothing");
    // Held: a wake-up does not cut the 3 seconds short.
    h.env.wake?.();
    await settle();
    assert.equal(looked, 1);
    h.clock.advance(QUESTION.againMs);
    await settle();
    assert.equal(looked, 2);
    assert.equal(h.sockets.length, 1, "it answered, so a socket opened");
    h.welcome();
    h.last().serverClose(1006);
    await h.tick();
    assert.equal(looked, 3);
    assert.equal(h.connection.state().status, "connecting", "after an answer, a no_session is a first one again");
    await h.tick();
    assert.equal(looked, 4);
    assert.equal(h.connection.state().status, "ended");
    assert.equal(h.sockets.length, 1);
  });

  for (const which of ["session", "recheck", "ask"] as const) {
    test(`a ${which === "ask" ? "question" : which === "session" ? "session lookup" : "recheck"} that never answers is read as no answer after 8 seconds, and its late answer changes nothing`, async () => {
      let hang = true;
      const late: Array<(v: unknown) => void> = [];
      const signals: AbortSignal[] = [];
      // Hanging, the request answers only when the test says, and after that at once, as asked.
      const pending = <T,>(value: T, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return hang ? new Promise<T>((resolve) => late.push(resolve as (v: unknown) => void)) : Promise.resolve(value);
      };
      const h = harness({
        ...(which === "session" ? { session: () => pending(SESSION) } : {}),
        ...(which === "recheck" ? { recheck: (signal: AbortSignal) => pending(true, signal) } : {}),
        ...(which === "ask" ? { ask: (signal: AbortSignal) => pending(ROOM, signal) } : {}),
      });
      await settle();
      if (which === "recheck") {
        h.welcome();
        h.last().serverClose(CLOSE.ended);
        await h.tick();
      }
      if (which === "ask") {
        await h.refused();
        await h.refused();
      }
      assert.equal(late.length, 1, "the request is out");
      const before = h.sockets.length;
      h.clock.advance(CLIENT_REQUEST_MS - 1);
      await settle();
      assert.equal(h.sockets.length, before, "nothing yet");
      if (which !== "session") assert.equal(signals[0]!.aborted, false, "its request still out");
      h.clock.advance(1);
      await settle();
      // The session lookup is shared with the page's screens, and pageSession() bounds it (client/live/sessionLookup.test.ts).
      if (which !== "session") assert.equal(signals[0]!.aborted, true, "its request ended, so its connection is free again (M5A1-OPUS-25)");
      if (which === "ask") assert.equal(h.sockets.length, before + 1, "no answer: the try goes on as before");
      else assert.ok(h.clock.nextAt() !== null, "no answer: asked again after the back-off");
      hang = false;
      // The late answer, a refusal or a not_found, ends nothing.
      late[0]!(which === "session" ? SESSION : which === "recheck" ? false : NOT_FOUND);
      await settle();
      assert.equal(h.connection.state().status, "connecting");
      if (which !== "ask") {
        await h.tick();
        assert.equal(h.sockets.length, before + 1, "asked again, it answered, and a socket opened");
      }
    });
  }

  test("at most one question a minute, however often the tries fail", async () => {
    const h = harness({ random: () => 0, ask: async () => Promise.reject(new ApiError(0, "network", null)) });
    await settle();
    while (h.clock.time < 5 * 60_000) await h.refused();
    assert.ok(h.sockets.length > 60, `${h.sockets.length} tries`);
    assert.ok(h.asked.length >= 4, `${h.asked.length} questions`);
    for (let i = 1; i < h.asked.length; i++) assert.ok(h.asked[i]!.at - h.asked[i - 1]!.at >= QUESTION.everyMs, `question ${i} came ${h.asked[i]!.at - h.asked[i - 1]!.at} ms after the one before`);
  });

  test("not_found ends it", async () => {
    const h = harness({ ask: async () => NOT_FOUND });
    await settle();
    await h.refused();
    await h.refused();
    assert.equal(h.connection.state().status, "ended");
    assert.equal(h.sockets.length, 2, "no try after it");
    h.env.wake!();
    h.clock.advance(10 * 60_000);
    await settle();
    assert.equal(h.sockets.length, 2);
    assert.equal(h.asked.length, 1);
  });

  test("a first no_session asks again 3 seconds later with no try between, and a second ends it", async () => {
    const answers = [NO_SESSION, NO_SESSION];
    const h = harness({ ask: async () => answers.shift() ?? ROOM });
    await settle();
    await h.refused();
    await h.refused();
    assert.equal(h.asked.length, 1);
    const at = h.clock.time;
    assert.equal(h.connection.state().status, "connecting", "one no_session ends nothing");
    assert.equal(h.sockets.length, 2, "no try after it");
    h.env.wake!();
    await settle();
    assert.equal(h.asked.length, 1, "a wake-up does not cut the wait short");
    h.clock.advance(QUESTION.againMs - 1);
    await settle();
    assert.equal(h.asked.length, 1);
    h.clock.advance(1);
    await settle();
    assert.equal(h.asked.length, 2);
    assert.equal(h.asked[1]!.at - at, QUESTION.againMs);
    assert.equal(h.connection.state().status, "ended");
    assert.equal(h.sockets.length, 2);

    // A password change's new cookie arrived in the meantime.
    const after = [NO_SESSION, ROOM];
    const g = harness({ ask: async () => after.shift() ?? ROOM });
    await settle();
    await g.refused();
    await g.refused();
    g.clock.advance(QUESTION.againMs);
    await settle();
    assert.equal(g.asked.length, 2);
    assert.equal(g.sockets.length, 3, "the try goes on after the second answer");
    g.welcome();
    assert.equal(g.connection.state().status, "open");
  });

  test("a no_session, a question that got no answer, and a second no_session end it, since no answer came between", async () => {
    const answers: Array<LiveAnswer | "network"> = [NO_SESSION, "network", NO_SESSION];
    const h = harness({
      ask: async () => {
        const next = answers.shift() ?? ROOM;
        if (next === "network") throw new ApiError(0, "network", null);
        return next;
      },
    });
    await settle();
    await h.refused();
    await h.refused();
    h.clock.advance(QUESTION.againMs);
    await settle();
    assert.equal(h.asked.length, 2);
    assert.equal(h.sockets.length, 3, "no answer: the try goes on");
    while (h.asked.length < 3 && h.clock.time < 5 * 60_000) await h.refused();
    assert.equal(h.connection.state().status, "ended");
  });

  for (const [cap, words] of [
    ["session", "tabs"],
    ["account", "tabs"],
    ["address", "crowd"],
    ["server", "crowd"],
  ] as const) {
    test(`too_many_sockets for the ${cap}'s cap shows the ${words} words and keeps trying, a minute apart at most`, async () => {
      const random = () => 0.999999;
      const h = harness({ random, ask: async () => tooMany(cap) });
      await settle();
      await h.refused();
      assert.equal(h.full(), null, "no words before the question");
      await h.refused();
      assert.equal(h.asked.length, 1);
      assert.equal(h.full(), words);
      assert.equal(h.sockets.length, 3, "it keeps trying");
      const waits: number[] = [];
      for (let i = 0; i < 12; i++) {
        const start = h.clock.time;
        await h.refused();
        waits.push(h.clock.time - start);
      }
      assert.equal(waits.at(-1), backoffDelay(30, random, BACKOFF.busyCapMs), "the longest wait is a minute");
      assert.equal(h.connection.state().status, "connecting");
      assert.equal(h.full(), words);
    });
  }

  test("204 keeps trying, and while upgrades still fail after it the longest wait is a minute", async () => {
    const random = () => 0.5;
    const h = harness({ random });
    await settle();
    await h.refused();
    await h.refused();
    assert.equal(h.asked.length, 1);
    assert.equal(h.full(), null);
    const waits: number[] = [];
    for (let i = 0; i < 12; i++) {
      const start = h.clock.time;
      await h.refused();
      waits.push(h.clock.time - start);
    }
    assert.equal(waits.at(-1), BACKOFF.busyCapMs);
    assert.equal(h.connection.state().status, "connecting");
  });

  for (const [name, answer] of [
    ["a server error", { status: 500, error: "internal", cap: null }],
    ["a bad gateway with no body", { status: 502, error: null, cap: null }],
    ["the limiter's 429", { status: 429, error: "rate_limited", cap: null }],
    ["a preview's 400", { status: 400, error: "previewing", cap: null }],
    ["a question that never arrived", "network"],
  ] as const) {
    test(`${name} goes on trying as before`, async () => {
      const random = () => 0.5;
      const h = harness({ random, ask: async () => (answer === "network" ? Promise.reject(new ApiError(0, "network", null)) : answer) });
      await settle();
      await h.refused();
      await h.refused();
      assert.equal(h.asked.length, 1);
      assert.equal(h.sockets.length, 3);
      const waits: number[] = [];
      for (let i = 0; i < 10; i++) {
        const start = h.clock.time;
        await h.refused();
        waits.push(h.clock.time - start);
      }
      assert.equal(Math.max(...waits), BACKOFF.capMs, "the longest wait stays 5 seconds");
      assert.equal(h.full(), null);
      assert.equal(h.connection.state().status, "connecting");
    });
  }

  test("a welcome starts the words and the raised wait over", async () => {
    const h = harness({ ask: async () => tooMany("session") });
    await settle();
    await h.refused();
    await h.refused();
    assert.equal(h.full(), "tabs");
    h.welcome();
    h.last().serverClose(1006);
    assert.equal(h.full(), null, "the words go with the welcome");
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const start = h.clock.time;
      await h.refused();
      waits.push(h.clock.time - start);
    }
    assert.ok(h.clock.time - h.asked[0]!.at < QUESTION.everyMs, "no second question yet");
    assert.deepEqual(waits, [250, 500, 1000, 2000, 4000, 5000, 5000, 5000], "the longest wait is 5 seconds again");
  });

  test("a welcome starts the count of tries over, and a first no_session", async () => {
    const answers: Array<LiveAnswer | "network"> = [NO_SESSION, "network", NO_SESSION, ROOM];
    const h = harness({
      ask: async () => {
        const next = answers.shift() ?? ROOM;
        if (next === "network") throw new ApiError(0, "network", null);
        return next;
      },
    });
    await settle();
    await h.refused();
    await h.refused();
    h.clock.advance(QUESTION.againMs);
    await settle();
    assert.equal(h.asked.length, 2);
    h.welcome();
    for (let i = 0; i < 3; i++) {
      h.clock.advance(CLIENT_PING_MS);
      h.last().message({ t: "pong" });
    }
    h.last().serverClose(1006);
    await h.tick();
    await h.refused();
    assert.equal(h.asked.length, 2, "one try that never opened since the welcome asks nothing");
    await h.refused();
    assert.equal(h.asked.length, 3);
    assert.equal(h.connection.state().status, "connecting", "a no_session after a welcome is a first one again");
    h.clock.advance(QUESTION.againMs);
    await settle();
    assert.equal(h.asked.length, 4);
    h.welcome();
    assert.equal(h.connection.state().status, "open");
  });

  test("a refused recheck after 4001 ends nothing at once: it is asked again 3 seconds later, and a second refusal ends it", async () => {
    for (const second of [true, false]) {
      const answers = [false, second];
      let asked = 0;
      const h = harness({
        recheck: async () => {
          asked++;
          return answers.shift() ?? true;
        },
      });
      await settle();
      h.welcome();
      h.last().serverClose(CLOSE.ended);
      await h.tick();
      assert.equal(asked, 1);
      const at = h.clock.time;
      assert.equal(h.connection.state().status, "connecting", "one refusal ends nothing");
      assert.equal(h.sockets.length, 1);
      h.env.wake!();
      await settle();
      assert.equal(asked, 1, "a wake-up does not cut the wait short");
      await h.tick();
      assert.equal(asked, 2);
      assert.equal(h.clock.time - at, QUESTION.againMs);
      if (second) {
        assert.equal(h.sockets.length, 2, "the new cookie arrived: a socket");
        h.welcome();
        assert.equal(h.connection.state().status, "open");
      } else {
        assert.equal(h.connection.state().status, "ended");
        assert.equal(h.sockets.length, 1);
      }
    }
  });

  test("a refusal, a recheck that got no answer, and a second refusal end it", async () => {
    const answers: Array<boolean | "fail"> = [false, "fail", false];
    const h = harness({
      recheck: async () => {
        const next = answers.shift() ?? true;
        if (next === "fail") throw new Error("offline");
        return next;
      },
    });
    await settle();
    h.welcome();
    h.last().serverClose(CLOSE.ended);
    for (let i = 0; i < 2; i++) {
      await h.tick();
      assert.equal(h.connection.state().status, "connecting", `after answer ${i + 1}`);
    }
    await h.tick();
    assert.equal(h.connection.state().status, "ended");
    assert.equal(h.sockets.length, 1);
  });

  test("an answer to the recheck starts its count of refusals over", async () => {
    const answers = [false, true, false, true];
    const h = harness({ recheck: async () => answers.shift() ?? true });
    await settle();
    h.welcome();
    h.last().serverClose(CLOSE.ended);
    await h.tick();
    await h.tick();
    assert.equal(h.sockets.length, 2);
    h.welcome();
    h.last().serverClose(CLOSE.ended);
    await h.tick();
    assert.equal(h.connection.state().status, "connecting", "a refusal after an answer is a first one again");
    await h.tick();
    assert.equal(h.sockets.length, 3);
  });

  for (const between of [ROOM, tooMany("session")]) {
    test(`a ${between.status} between two no_sessions a minute apart starts their count over`, async () => {
      const answers = [NO_SESSION, between, NO_SESSION];
      const h = harness({ ask: async () => answers.shift() ?? ROOM });
      await settle();
      await h.refused();
      await h.refused();
      h.clock.advance(QUESTION.againMs);
      await settle();
      assert.equal(h.asked.length, 2);
      while (h.asked.length < 3 && h.clock.time < 5 * 60_000) await h.refused();
      assert.equal(h.asked.length, 3);
      assert.equal(h.connection.state().status, "connecting", "a first no_session again");
    });
  }

  test("4002, no hello in the server's 10 seconds, is retried after the back-off", async () => {
    const h = harness();
    await settle();
    h.welcome();
    h.last().serverClose(CLOSE.noHello);
    assert.equal(h.connection.state().status, "connecting");
    h.clock.advance(250);
    await settle();
    assert.equal(h.sockets.length, 2);
  });
});
