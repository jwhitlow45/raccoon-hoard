import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, mock, test } from "node:test";
import fc from "fast-check";
import { countedConnect, LOOKUP_TUNNELS, PUBLIC_HOPS, STRICT_TUNNEL_WAIT_MS, STRICT_TUNNELS, TunnelCount, TunnelWaitEnded } from "../egress.ts";

/**
 * The outbound counts (docs/design/m5-coediting.md, section 7, Connections,
 * D-261222-45, M5D-OPUS-68): a slot taken before a CONNECT and held until
 * its socket closes, waiters in arrival order within their deadline, and
 * the lookups' share of the strict proxy's 8. server/live/outbound.itest.ts
 * runs the same counts through real CONNECTs.
 */

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("a tunnel count", () => {
  test("the server's numbers: 8 strict tunnels, 4 of them at most for lookups, 4 public hops, and a wait no longer than the breach check's 5 seconds", () => {
    assert.deepEqual([STRICT_TUNNELS, LOOKUP_TUNNELS, PUBLIC_HOPS, STRICT_TUNNEL_WAIT_MS], [8, 4, 4, 5_000]);
  });

  test("grants up to its limit, then waiters in arrival order as slots come back, each slot given back once", async () => {
    const count = new TunnelCount(2);
    const a = await count.acquire();
    const b = await count.acquire();
    const order: string[] = [];
    const c = count.acquire().then((r) => (order.push("c"), r));
    const d = count.acquire().then((r) => (order.push("d"), r));
    await flush();
    assert.equal(count.waiting, 2);
    a();
    a();
    await flush();
    assert.deepEqual(order, ["c"]);
    assert.equal(count.held, 2);
    b();
    await flush();
    assert.deepEqual(order, ["c", "d"]);
    (await c)();
    (await d)();
    assert.equal(count.held, 0);
  });

  test("a lookup waits past its share of 4 while a sign-in check behind it takes a free slot", async () => {
    const count = new TunnelCount(8, { lookup: 4 });
    const lookups = await Promise.all(Array.from({ length: 4 }, () => count.acquire({ share: "lookup" })));
    let fifth = false;
    const waiting = count.acquire({ share: "lookup" }).then((r) => ((fifth = true), r));
    const check = await count.acquire();
    assert.equal(fifth, false);
    assert.equal(count.heldBy("lookup"), 4);
    lookups[0]!();
    (await waiting)();
    check();
    for (const r of lookups) r();
    assert.equal(count.held, 0);
  });

  test("a waiter whose deadline passes, or whose signal aborts, leaves the queue and never takes a slot", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const count = new TunnelCount(1);
      const held = await count.acquire();
      const expired = count.acquire({ waitMs: 1_000 });
      const controller = new AbortController();
      const cancelled = count.acquire({ signal: controller.signal });
      mock.timers.tick(1_000);
      await assert.rejects(expired, TunnelWaitEnded);
      controller.abort();
      await assert.rejects(cancelled, TunnelWaitEnded);
      assert.equal(count.waiting, 0);
      held();
      assert.equal(count.held, 0, "no slot went to a waiter that left");
      await assert.rejects(count.acquire({ signal: AbortSignal.abort() }), TunnelWaitEnded);
    } finally {
      mock.timers.reset();
    }
  });

  test("a waiter whose request left by the time a slot frees is passed over, and the slot goes to the next", async () => {
    const count = new TunnelCount(1);
    const held = await count.acquire();
    let alive = true;
    const gone = count.acquire({ alive: () => alive });
    const next = count.acquire();
    alive = false;
    held();
    await assert.rejects(gone, TunnelWaitEnded);
    (await next)();
    assert.equal(count.held, 0);
  });

  test("a counted connect holds its slot until the socket closes, and gives it back at once when no socket opened", async () => {
    const count = new TunnelCount(1);
    const socket = new EventEmitter() as unknown as Socket & EventEmitter;
    Object.assign(socket, { destroyed: false });
    const ok = countedConnect((_o, cb) => cb(null, socket), count, {});
    const failing = countedConnect((_o, cb) => cb(new Error("refused"), null), count, {});
    const answers: Array<Error | null> = [];
    ok({}, (err) => answers.push(err));
    await flush();
    assert.equal(count.held, 1);
    failing({}, (err) => answers.push(err));
    await flush();
    assert.equal(answers.length, 1, "the second waits for the slot");
    socket.emit("close");
    await flush();
    assert.equal(answers[1]?.message, "refused");
    assert.equal(count.held, 0, "the failed CONNECT gave its slot back");
  });

  test("at random, a count never passes its limit or a share, and every waiter is granted or ends once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom("take", "lookup", "release", "abort", "leave"), fc.nat(20)), { maxLength: 120 }), async (steps) => {
        const count = new TunnelCount(3, { lookup: 2 });
        const held: Array<() => void> = [];
        const waiters: Array<{ controller: AbortController; alive: boolean; settled: number; share: boolean }> = [];
        for (const [step, pick] of steps) {
          if (step === "take" || step === "lookup") {
            const w = { controller: new AbortController(), alive: true, settled: 0, share: step === "lookup" };
            waiters.push(w);
            count.acquire({ ...(w.share ? { share: "lookup" } : {}), signal: w.controller.signal, alive: () => w.alive }).then(
              (release) => {
                w.settled++;
                held.push(release);
              },
              () => w.settled++,
            );
          } else if (step === "release" && held.length > 0) held.splice(pick % held.length, 1)[0]!();
          else if (step === "abort" && waiters.length > 0) waiters[pick % waiters.length]!.controller.abort();
          else if (step === "leave" && waiters.length > 0) waiters[pick % waiters.length]!.alive = false;
          await flush();
          // Named invariants: the limit, the share, and each waiter settled at most once.
          assert.ok(count.held <= 3, "the limit");
          assert.ok(count.heldBy("lookup") <= 2, "the share");
          assert.equal(count.held, held.length, "every slot held is one a waiter was granted");
          for (const w of waiters) assert.ok(w.settled <= 1, "settled once");
        }
        for (const w of waiters) w.controller.abort();
        for (const r of held.splice(0)) r();
        await flush();
        assert.equal(count.held, 0);
        assert.equal(count.waiting, 0);
        for (const w of waiters) assert.equal(w.settled, 1, "every waiter was granted or ended");
      }),
    );
  });
});
