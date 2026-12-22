import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { CLOSE } from "#shared/live/limits.ts";
import { connectLive } from "./connection.ts";
import { FakeClock, FakeEnv, FakeSocket, settle } from "./testing.ts";

/**
 * The connection under random drops, closes, sleeps, wake-ups, `4011`s and
 * refusals (docs/design/m5-coediting.md, section 12's The connection row),
 * with these invariants after every step:
 *
 * - **one socket**: the tab holds at most one socket not yet closed,
 * - **hello first**: each socket's first message is `hello`, and none is
 *   sent before it opens,
 * - **final**: after `4003`, `4005`, a refusal of the recheck or the
 *   tab's leaving, no socket opens again,
 * - **never stuck**: a connection that is not final has a socket or a
 *   timer, or a question in flight, so it always comes back.
 */

const Step = fc.oneof(
  fc.record({ k: fc.constant("open" as const) }),
  fc.record({ k: fc.constant("welcome" as const) }),
  fc.record({ k: fc.constant("pong" as const) }),
  fc.record({ k: fc.constant("close" as const), code: fc.constantFrom(1006, 1011, 1013, CLOSE.restarting, CLOSE.abuse, CLOSE.waiting, CLOSE.ended, CLOSE.violation, CLOSE.version, 1009) }),
  fc.record({ k: fc.constant("sleep" as const), ms: fc.integer({ min: 0, max: 90_000 }) }),
  fc.record({ k: fc.constant("wake" as const) }),
  fc.record({ k: fc.constant("answer" as const), both: fc.constantFrom(true, false, "fail" as const) }),
  fc.record({ k: fc.constant("leave" as const) }),
);

test("random drops, closes, sleeps, wake-ups and refusals keep one socket a tab, hello first, and the final states final", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(Step, { maxLength: 60 }), fc.double({ min: 0, max: 0.999, noNaN: true }), async (steps, r) => {
      const clock = new FakeClock();
      const env = new FakeEnv();
      const sockets: FakeSocket[] = [];
      const questions: Array<{ resolve: (b: boolean) => void; reject: (e: Error) => void }> = [];
      let left = false;
      let finalAt: number | null = null;
      const connection = connectLive({
        url: "ws://x/live",
        session: async () => "6b0c2a1e-1f7b-4d1a-9c3e-2b4f5a6c7d8e",
        recheck: () => new Promise((resolve, reject) => questions.push({ resolve, reject })),
        onState: () => undefined,
        createSocket: (url) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          return s;
        },
        clock,
        random: () => r,
        env,
      });
      await settle();
      for (const step of steps) {
        const s = sockets.at(-1);
        if (step.k === "open" && s && s.readyState === 0) s.open();
        else if (step.k === "welcome" && s && s.readyState === 1) s.message({ t: "welcome", v: 1, member: "m", name: "n", color: 0 });
        else if (step.k === "pong" && s && s.readyState === 1) s.message({ t: "pong" });
        else if (step.k === "close" && s && s.readyState !== 3) s.serverClose(step.code);
        else if (step.k === "sleep") clock.advance(step.ms);
        else if (step.k === "wake") env.wake?.();
        else if (step.k === "answer" && questions.length > 0) {
          const q = questions.shift()!;
          if (step.both === "fail") q.reject(new Error("offline"));
          else q.resolve(step.both);
        } else if (step.k === "leave") {
          connection.dispose();
          left = true;
        }
        await settle();

        const status = connection.state().status;
        const final = left || status === "stopped" || status === "updating" || status === "ended";
        if (final && finalAt === null) finalAt = sockets.length;
        // one socket
        assert.ok(sockets.filter((x) => x.readyState !== 3 && x.closedWith === null).length <= 1, "one socket");
        // hello first
        for (const x of sockets) if (x.sent.length > 0) assert.equal(x.sent[0]!.t, "hello", "hello first");
        // final
        if (finalAt !== null) assert.equal(sockets.length, finalAt, "no socket after a final state");
        // never stuck
        if (!final) {
          const live = sockets.some((x) => x.readyState !== 3 && x.closedWith === null);
          assert.ok(live || clock.nextAt() !== null || questions.length > 0, "never stuck");
        }
      }
    }),
    { numRuns: 300 },
  );
});
