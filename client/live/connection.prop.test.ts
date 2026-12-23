import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { CLIENT_HELLO_MS, CLIENT_OPEN_MS, CLIENT_REQUEST_MS, CLOSE, QUESTION } from "#shared/live/limits.ts";
import { ApiError, type LiveAnswer } from "../lib/api.ts";
import { connectLive, type LiveFull } from "./connection.ts";
import { FakeClock, FakeEnv, FakeSocket, settle } from "./testing.ts";

/**
 * The connection under random drops, closes, sleeps, wake-ups, `4011`s,
 * refusals, session lookups that fail, are refused or never answer, and
 * the question's answers, some of them after the 8 seconds they had
 * (docs/design/m5-coediting.md, section 12's The connection row), with
 * these invariants after every step:
 *
 * - **one socket**: the tab holds at most one socket not yet closed,
 * - **hello first**: each socket's first message is `hello`, and none is
 *   sent before it opens,
 * - **hello in time**: no socket waits past 20 seconds from its creation
 *   to open, or past 8 seconds from its open for its `welcome`,
 * - **final**: after `4003`, `4005`, an end or the tab's leaving, no
 *   socket opens again, no question is asked, and the state stays as it is,
 * - **ends for a reason**: the connection ends only at a second refusal of
 *   the recheck, a second `no_session` in a row from the question or the
 *   session's lookup, a `not_found` or a `session_changed`, and an answer
 *   that came after its 8 seconds changes nothing,
 * - **after the fails**: no question is asked before 2 tries in a row
 *   since the last welcome never opened,
 * - **a minute apart**: questions are at least a minute apart, but for the
 *   one asked again after a first `no_session`,
 * - **words**: while it connects, the state names the cap of the latest
 *   `too_many_sockets` since the last welcome, `204` or `no_session`,
 * - **never stuck**: a connection that is not final has a socket or a
 *   timer, or a recheck or a question in flight, so it always comes back.
 */

const ANSWERS = {
  room: { status: 204, error: null, cap: null },
  noSession: { status: 401, error: "no_session", cap: null },
  notFound: { status: 404, error: "not_found", cap: null },
  tabs: { status: 429, error: "too_many_sockets", cap: "session" },
  crowd: { status: 429, error: "too_many_sockets", cap: "address" },
  internal: { status: 500, error: "internal", cap: null },
  limited: { status: 429, error: "rate_limited", cap: null },
} as const satisfies Record<string, LiveAnswer>;
type AnswerName = keyof typeof ANSWERS | "network";

const Step = fc.oneof(
  fc.record({ k: fc.constant("open" as const) }),
  fc.record({ k: fc.constant("welcome" as const) }),
  fc.record({ k: fc.constant("pong" as const) }),
  fc.record({ k: fc.constant("close" as const), code: fc.constantFrom(1006, 1006, 1011, 1013, CLOSE.restarting, CLOSE.abuse, CLOSE.waiting, CLOSE.ended, CLOSE.noHello, CLOSE.violation, CLOSE.version, 1009) }),
  fc.record({ k: fc.constant("sleep" as const), ms: fc.integer({ min: 0, max: 90_000 }) }),
  fc.record({ k: fc.constant("wake" as const) }),
  fc.record({ k: fc.constant("answer" as const), both: fc.constantFrom(true, false, "fail" as const) }),
  fc.record({ k: fc.constant("ask" as const), answer: fc.constantFrom<AnswerName>("room", "noSession", "noSession", "notFound", "tabs", "crowd", "internal", "limited", "network") }),
  fc.record({ k: fc.constant("session" as const), mode: fc.constantFrom("ok" as const, "ok" as const, "network" as const, "changed" as const, "refused" as const, "hang" as const) }),
  fc.record({ k: fc.constant("leave" as const) }),
);

const FULL: Partial<Record<AnswerName, LiveFull | null>> = { room: null, noSession: null, tabs: "tabs", crowd: "crowd" };

test("random drops, closes, sleeps, wake-ups, refusals and answers keep one socket a tab, hello first and in time, the final states final, and the questions rare", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(Step, { maxLength: 80 }), fc.double({ min: 0, max: 0.999, noNaN: true }), async (steps, r) => {
      const clock = new FakeClock();
      const env = new FakeEnv();
      const sockets: FakeSocket[] = [];
      const created = new Map<FakeSocket, number>();
      const welcomed = new Set<FakeSocket>();
      const opened = new Map<FakeSocket, number>();
      const rechecks: Array<{ at: number; resolve: (b: boolean) => void; reject: (e: Error) => void }> = [];
      const questions: Array<{ at: number; resolve: (a: LiveAnswer) => void; reject: (e: Error) => void }> = [];
      const asked: Array<{ at: number; answer: AnswerName | null }> = [];
      let sessionMode: "ok" | "network" | "changed" | "refused" | "hang" = "ok";
      // What the rules say the connection holds, kept beside it.
      const model = { recheckRefused: false, noSession: false, full: null as LiveFull | null };
      let left = false;
      let finalAt: { sockets: number; questions: number; status: string } | null = null;
      const connection = connectLive({
        url: "ws://x/live",
        session: async () => {
          if (sessionMode === "network") throw new ApiError(0, "network", null);
          if (sessionMode === "changed") throw new ApiError(409, "session_changed", null);
          if (sessionMode === "refused") throw new ApiError(401, "no_session", null);
          if (sessionMode === "hang") return new Promise<string>(() => undefined);
          return "6b0c2a1e-1f7b-4d1a-9c3e-2b4f5a6c7d8e";
        },
        recheck: () => new Promise((resolve, reject) => rechecks.push({ at: clock.time, resolve, reject })),
        ask: () => {
          // after the fails
          let run = 0;
          for (let i = sockets.length - 1; i >= 0 && !sockets[i]!.opened; i--) run++;
          assert.ok(run >= QUESTION.afterFails, `a question after ${run} tries in a row that never opened`);
          // a minute apart
          const before = asked.at(-1);
          if (before) assert.ok(clock.time - before.at >= QUESTION.everyMs || before.answer === "noSession", `a question ${clock.time - before.at} ms after one answered ${before.answer}`);
          asked.push({ at: clock.time, answer: null });
          return new Promise((resolve, reject) => questions.push({ at: clock.time, resolve, reject }));
        },
        onState: () => undefined,
        createSocket: (url) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          created.set(s, clock.time);
          return s;
        },
        clock,
        random: () => r,
        env,
      });
      await settle();
      for (const step of steps) {
        const s = sockets.at(-1);
        const statusBefore = connection.state().status;
        const refusedBefore = { ...model };
        if (step.k === "open" && s && s.readyState === 0) {
          s.open();
          opened.set(s, clock.time);
        }
        else if (step.k === "welcome" && s && s.readyState === 1) {
          s.message({ t: "welcome", v: 1, member: "m", name: "n", color: 0 });
          if (!left && finalAt === null) {
            welcomed.add(s);
            model.noSession = false;
            model.full = null;
          }
        } else if (step.k === "pong" && s && s.readyState === 1) s.message({ t: "pong" });
        else if (step.k === "close" && s && s.readyState !== 3) s.serverClose(step.code);
        else if (step.k === "sleep") clock.advance(step.ms);
        else if (step.k === "wake") env.wake?.();
        else if (step.k === "answer" && rechecks.length > 0) {
          const q = rechecks.shift()!;
          // An answer after its 8 seconds was read as none, and changes nothing.
          const late = clock.time - q.at >= CLIENT_REQUEST_MS;
          if (step.both === "fail") q.reject(new Error("offline"));
          else {
            q.resolve(step.both);
            if (!late) model.recheckRefused = !step.both;
          }
        } else if (step.k === "ask" && questions.length > 0) {
          const q = questions.shift()!;
          const late = clock.time - q.at >= CLIENT_REQUEST_MS;
          if (!late) asked.at(-1)!.answer = step.answer;
          if (step.answer === "network") q.reject(new ApiError(0, "network", null));
          else {
            q.resolve(ANSWERS[step.answer]);
            if (!late && step.answer === "noSession") model.noSession = true;
            else if (!late && (step.answer === "room" || step.answer === "tabs" || step.answer === "crowd")) model.noSession = false;
          }
          const words = FULL[step.answer];
          if (!late && words !== undefined) model.full = words;
        } else if (step.k === "session") sessionMode = step.mode;
        else if (step.k === "leave") {
          connection.dispose();
          left = true;
        }
        await settle();

        const status = connection.state().status;
        const final = left || status === "stopped" || status === "updating" || status === "ended";
        // ends for a reason
        if (status === "ended" && statusBefore !== "ended") {
          const reason =
            sessionMode === "changed" ||
            sessionMode === "refused" ||
            (step.k === "answer" && step.both === false && refusedBefore.recheckRefused) ||
            (step.k === "ask" && (step.answer === "notFound" || (step.answer === "noSession" && refusedBefore.noSession)));
          assert.ok(reason, `ended at ${JSON.stringify(step)}`);
        }
        // final
        if (finalAt !== null) {
          assert.equal(sockets.length, finalAt.sockets, "no socket after a final state");
          assert.equal(asked.length, finalAt.questions, "no question after a final state");
          assert.equal(status, finalAt.status, "a final state stays");
        } else if (final) finalAt = { sockets: sockets.length, questions: asked.length, status };
        // one socket
        assert.ok(sockets.filter((x) => x.readyState !== 3 && x.closedWith === null).length <= 1, "one socket");
        // hello first
        for (const x of sockets) if (x.sent.length > 0) assert.equal(x.sent[0]!.t, "hello", "hello first");
        // hello in time
        if (!left) {
          for (const x of sockets) {
            if (welcomed.has(x) || x.readyState === 3) continue;
            const openedAt = opened.get(x);
            if (openedAt === undefined) assert.ok(clock.time - created.get(x)! < CLIENT_OPEN_MS, `a socket waited ${clock.time - created.get(x)!} ms to open`);
            else assert.ok(clock.time - openedAt < CLIENT_HELLO_MS, `a socket waited ${clock.time - openedAt} ms from its open for its welcome`);
          }
        }
        // words
        const state = connection.state();
        if (!final && state.status === "connecting") assert.equal(state.full, model.full, "words");
        // never stuck
        if (!final) {
          const live = sockets.some((x) => x.readyState !== 3 && x.closedWith === null);
          assert.ok(live || clock.nextAt() !== null || rechecks.length > 0 || questions.length > 0, "never stuck");
        }
      }
    }),
    { numRuns: 400 },
  );
});
