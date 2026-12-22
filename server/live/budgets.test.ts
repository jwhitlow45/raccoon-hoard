import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import fc from "fast-check";
import type { WebSocket } from "ws";
import { CLOSE, FRAME_RATE, OTHER_RATE, SEND_BUFFER, SOCKET_CAPS } from "#shared/live/limits.ts";
import { RateGate, TokenBucket } from "./budgets.ts";
import { deliver, queue, SendBuffers, type Outlet } from "./deliver.ts";
import { SeatRegistry } from "./registry.ts";

/**
 * The socket's counters (docs/design/m5-coediting.md, section 7): the
 * rates, the caps and floors of the seats, and the send buffer's shares
 * and server cap, each against a clock and sockets the test drives.
 */

describe("the rates", () => {
  test("a token bucket gives its burst, then its rate, and never moves back in time", () => {
    const bucket = new TokenBucket({ perSec: 10, burst: 30 }, 0);
    let taken = 0;
    while (bucket.take(0)) taken++;
    assert.equal(taken, 30);
    assert.equal(bucket.take(99), false, "a tenth of a second is not yet a token");
    assert.equal(bucket.take(100), true);
    assert.equal(bucket.take(50), false, "a time before the last refills nothing");
  });

  test("frames past 100 a second and a burst of 200 are dropped, not closed", () => {
    const gate = new RateGate(FRAME_RATE, 0);
    const verdicts = Array.from({ length: 250 }, () => gate.accept(0));
    assert.equal(verdicts.filter((v) => v === "ok").length, 200);
    assert.equal(verdicts.filter((v) => v === "drop").length, 50);
    assert.ok(!verdicts.includes("abuse"));
  });

  test("past three times a rate for 10 seconds is abuse, and only then", () => {
    for (const rate of [FRAME_RATE, OTHER_RATE]) {
      const gate = new RateGate(rate, 0);
      const perSecond = rate.perSec * 3.5;
      let abusedAt: number | null = null;
      for (let ms = 0; ms < 12_000 && abusedAt === null; ms += 1000 / perSecond) if (gate.accept(Math.floor(ms)) === "abuse") abusedAt = ms;
      assert.ok(abusedAt !== null && abusedAt >= 10_000 && abusedAt < 11_000, `${rate.perSec} a second: abuse at ${abusedAt}`);
    }
  });

  test("three times a rate, however long, is dropped and never abuse", () => {
    const gate = new RateGate(OTHER_RATE, 0);
    for (let ms = 0; ms < 60_000; ms += 1000 / 30) assert.notEqual(gate.accept(Math.floor(ms)), "abuse");
  });

  test("a pause of a few seconds ends a streak", () => {
    const gate = new RateGate(OTHER_RATE, 0);
    const burst = (from: number, seconds: number) => {
      let last: string = "ok";
      for (let ms = from; ms < from + seconds * 1000; ms += 25) last = gate.accept(ms);
      return last;
    };
    assert.notEqual(burst(0, 8), "abuse");
    assert.notEqual(burst(11_000, 8), "abuse", "the second streak starts again");
  });
});

describe("the seats", () => {
  const fields = (session: string, address: string, account: string, campaign = "c1") => ({ session, address, account, campaign });

  test("8 a session, 16 an address and the server's total, each refusing the next, and a release giving back the seat once", () => {
    const r = new SeatRegistry();
    const seats = Array.from({ length: SOCKET_CAPS.perSession }, (_, i) => r.take(fields("s1", `a${i}`, "acc1"))!);
    assert.equal(r.take(fields("s1", "a99", "acc1")), null);
    r.release(seats[0]!);
    r.release(seats[0]!);
    assert.equal(r.sessionCount("s1"), 7);
    assert.ok(r.take(fields("s1", "a99", "acc1")));
    const byAddress = Array.from({ length: SOCKET_CAPS.perAddress }, (_, i) => r.take(fields(`s${i + 10}`, "shared", `acc${i}`)));
    assert.ok(byAddress.every((s) => s !== null));
    assert.equal(r.take(fields("s99", "shared", "acc99")), null);
    const small = new SeatRegistry({ total: 3 });
    for (let i = 0; i < 3; i++) assert.ok(small.take(fields(`s${i}`, `a${i}`, `acc${i}`)));
    assert.equal(small.take(fields("s9", "a9", "acc9")), null);
  });

  test("the floors: a new account past the count is refused, and one already holding floors is not", () => {
    const r = new SeatRegistry({ floorAccounts: 2 });
    const first = r.take(fields("s1", "a1", "acc1"))!;
    assert.ok(r.take(fields("s2", "a2", "acc2")));
    assert.equal(r.take(fields("s3", "a3", "acc3")), null);
    assert.ok(r.take(fields("s1", "a1", "acc1")), "acc1 holds floors already");
    r.release(first);
    assert.equal(r.floorAccounts, 2, "acc1 holds its floors while a seat of it stays");
    assert.equal(r.take(fields("s3", "a3", "acc3")), null);
  });

  test("ending a session ends each of its seats, once, and tells a seat's socket when it has one", () => {
    const r = new SeatRegistry();
    const a = r.take(fields("s1", "a1", "acc1"))!;
    const b = r.take(fields("s1", "a1", "acc1", "c2"))!;
    const other = r.take(fields("s2", "a1", "acc1"))!;
    let told = 0;
    a.onEnded = () => told++;
    assert.equal(r.endSessions(["s1"]), 2);
    r.endSessions(["s1"]);
    assert.equal(told, 1);
    assert.ok(a.ended && b.ended && !other.ended);
  });

  test("a campaign's seats of the named accounts, and no others", () => {
    const r = new SeatRegistry();
    const mine = r.take(fields("s1", "a1", "acc1", "c1"))!;
    r.take(fields("s2", "a1", "acc2", "c1"));
    r.take(fields("s3", "a1", "acc1", "c2"));
    assert.deepEqual(r.seatsOf("c1", new Set(["acc1"])), [mine]);
  });

  test("taking and releasing seats at random keeps every count equal to the seats held", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.boolean(), fc.nat(5), fc.nat(5), fc.nat(5), fc.nat(9)), { maxLength: 300 }), (steps) => {
        const r = new SeatRegistry({ perSession: 3, perAddress: 4, total: 10, floorAccounts: 4 });
        const held: ReturnType<SeatRegistry["take"]>[] = [];
        for (const [take, s, a, acc, pick] of steps) {
          if (take) {
            const seat = r.take(fields(`s${s}`, `a${a}`, `acc${acc}`));
            if (seat) held.push(seat);
          } else if (held.length > 0) {
            const seat = held.splice(pick % held.length, 1)[0]!;
            r.release(seat);
          }
          assert.equal(r.total, held.length);
          assert.ok(r.total <= 10);
          for (let i = 0; i <= 5; i++) {
            assert.equal(r.sessionCount(`s${i}`), held.filter((h) => h!.session === `s${i}`).length);
            assert.ok(r.sessionCount(`s${i}`) <= 3 && r.addressCount(`a${i}`) <= 4);
          }
          assert.equal(r.floorAccounts, new Set(held.map((h) => h!.account)).size);
          assert.ok(r.floorAccounts <= 4);
        }
      }),
    );
  });
});

/** A socket that queues what it is sent, and writes it to the kernel when the test says. */
class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  pending: Array<() => void> = [];
  sent: Buffer[] = [];
  closedWith: number | null = null;
  terminated = false;
  send(data: Buffer, _opts: unknown, cb: () => void): void {
    this.sent.push(data);
    this.pending.push(cb);
  }
  /** The kernel took every queued byte. */
  flush(): void {
    for (const cb of this.pending.splice(0)) cb();
  }
  close(code: number): void {
    this.closedWith = code;
    this.readyState = 2;
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
    for (const cb of this.pending.splice(0)) cb();
    this.emit("close");
  }
}

let nextOutlet = 0;
function outlet(account: string, session = `${account}-s`, address = `${account}-a`): Outlet & { ws: FakeWs } {
  return { id: `o${++nextOutlet}`, account, session, address, ws: new FakeWs() as unknown as WebSocket & FakeWs, queued: 0, settled: false, closing: false };
}

const quiet = { warn: () => undefined };

describe("the send buffer", () => {
  const KIB = 1024;
  const MIB = 1024 * KIB;

  test("a message past the socket's 16 MiB, the session's 24 MiB or the address's 32 MiB closes that socket 1013", () => {
    const cases: Array<{ name: string; make: () => Outlet[] }> = [
      { name: "socket", make: () => [outlet("a")] },
      { name: "session", make: () => [outlet("a", "s"), outlet("a", "s")] },
      { name: "address", make: () => [outlet("a", "s1", "x"), outlet("b", "s2", "x"), outlet("c", "s3", "x")] },
    ];
    for (const { name, make } of cases) {
      const buffers = new SendBuffers({ server: 1024 * MIB });
      const outlets = make();
      const share = name === "socket" ? SEND_BUFFER.socket : name === "session" ? SEND_BUFFER.session : SEND_BUFFER.address;
      const chunk = MIB;
      let filled = 0;
      let i = 0;
      while (filled + chunk <= share) {
        const o = outlets[i++ % outlets.length]!;
        if (o.queued + chunk > SEND_BUFFER.socket) continue;
        assert.ok(queue(o, Buffer.alloc(chunk), buffers, quiet), `${name} at ${filled}`);
        filled += chunk;
      }
      const last = outlets.find((o) => o.queued + chunk <= SEND_BUFFER.socket) ?? outlets[0]!;
      assert.equal(queue(last, Buffer.alloc(chunk), buffers, quiet), false, `${name}: one past the share`);
      assert.equal((last.ws as unknown as FakeWs).closedWith, CLOSE.overloaded, name);
      assert.equal(last.queued, 0, "its bytes left the counts at once");
    }
  });

  test("at the server's cap the socket of the account furthest above its floor closes 1013, whoever is sent to, and the overload is logged", () => {
    const lines: Array<Record<string, unknown>> = [];
    const buffers = new SendBuffers({ server: 2 * MIB + 4 * 128 * KIB, floorAccounts: 4 });
    assert.equal(buffers.aboveFloorCap, 2 * MIB);
    const big = outlet("big");
    const middle = outlet("middle");
    const reader = outlet("reader");
    assert.ok(queue(big, Buffer.alloc(1536 * KIB), buffers, quiet));
    assert.ok(queue(middle, Buffer.alloc(640 * KIB), buffers, quiet));
    assert.equal(buffers.aboveFloors, 1408 * KIB + 512 * KIB);
    // The reader is inside its floor: it is never refused, and the account furthest above its floor pays.
    assert.ok(queue(reader, Buffer.alloc(128 * KIB), buffers, { warn: (f) => lines.push(f) }));
    assert.ok(queue(middle, Buffer.alloc(256 * KIB), buffers, { warn: (f) => lines.push(f) }));
    assert.equal((big.ws as unknown as FakeWs).closedWith, CLOSE.overloaded);
    assert.equal((middle.ws as unknown as FakeWs).closedWith, null);
    assert.deepEqual(lines, [{ cap: "queued", bytes: 1536 * KIB + 640 * KIB + 128 * KIB, accountId: "big", socketId: big.id }]);
    assert.equal(middle.queued, 896 * KIB);
  });

  test("of the account furthest above its floor, the socket holding the most closes", () => {
    const buffers = new SendBuffers({ server: 2 * MIB + 4 * 128 * KIB, floorAccounts: 4 });
    const less = outlet("big", "s1");
    const most = outlet("big", "s2");
    const other = outlet("other");
    assert.ok(queue(less, Buffer.alloc(640 * KIB), buffers, quiet));
    assert.ok(queue(most, Buffer.alloc(1024 * KIB), buffers, quiet));
    assert.ok(queue(other, Buffer.alloc(768 * KIB), buffers, quiet));
    assert.equal((most.ws as unknown as FakeWs).closedWith, CLOSE.overloaded);
    assert.equal((less.ws as unknown as FakeWs).closedWith, null);
    assert.equal((other.ws as unknown as FakeWs).closedWith, null);
  });

  test("a message that alone passes the room above the floors closes its own socket, never one inside its floor", () => {
    const buffers = new SendBuffers({ server: 2 * 128 * KIB + 256 * KIB, floorAccounts: 2 });
    const inside = outlet("inside");
    const sender = outlet("sender");
    assert.ok(queue(inside, Buffer.alloc(100 * KIB), buffers, quiet));
    assert.equal(queue(sender, Buffer.alloc(600 * KIB), buffers, quiet), false);
    assert.equal((sender.ws as unknown as FakeWs).closedWith, CLOSE.overloaded);
    assert.equal((inside.ws as unknown as FakeWs).closedWith, null);
    assert.equal(buffers.total, 100 * KIB, "the server's cap held");
  });

  test("an account inside its floor is always admitted, whatever the others hold", () => {
    const buffers = new SendBuffers({ server: MIB + 2 * 128 * KIB, floorAccounts: 2 });
    const hog = outlet("hog");
    assert.ok(queue(hog, Buffer.alloc(MIB + 128 * KIB), buffers, quiet));
    const small = outlet("small");
    for (let i = 0; i < 128; i++) assert.ok(queue(small, Buffer.alloc(KIB), buffers, quiet), `the floor's KiB ${i}`);
    assert.equal((small.ws as unknown as FakeWs).closedWith, null);
  });

  test("bytes written to the kernel leave the counts, a closed socket's all at once, and a late write callback changes nothing", () => {
    const buffers = new SendBuffers();
    const o = outlet("a");
    queue(o, Buffer.alloc(1000), buffers, quiet);
    queue(o, Buffer.alloc(500), buffers, quiet);
    assert.equal(buffers.total, 1500);
    const ws = o.ws as unknown as FakeWs;
    ws.pending.shift()!();
    assert.equal(buffers.total, 500);
    buffers.settle(o);
    assert.equal(buffers.total, 0);
    ws.flush();
    assert.equal(buffers.total, 0);
    assert.equal(o.queued, 0);
  });

  test("deliver encodes JSON from the socket's own message and skips a closing socket", () => {
    const buffers = new SendBuffers();
    const o = outlet("a");
    assert.ok(deliver(o, { t: "pong" }, buffers, quiet));
    assert.equal((o.ws as unknown as FakeWs).sent[0]!.toString("utf8"), '{"t":"pong"}');
    o.closing = true;
    assert.equal(deliver(o, { t: "pong" }, buffers, quiet), false);
  });

  test("at random, the counts stay equal to the bytes each socket holds, the floors stay free and the cap holds", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(6), fc.integer({ min: 1, max: 600 }), fc.boolean()), { maxLength: 200 }), (steps) => {
        const buffers = new SendBuffers({ socket: 2_000, session: 3_000, address: 4_000, server: 2_000 + 8 * 100, floor: 100, floorAccounts: 8 });
        const outlets = Array.from({ length: 7 }, (_, i) => outlet(`acc${i % 4}`, `s${i % 5}`, `x${i % 3}`));
        for (const [pick, size, flush] of steps) {
          const o = outlets[pick]!;
          if (flush) (o.ws as unknown as FakeWs).flush();
          else if (!o.closing) queue(o, Buffer.alloc(size), buffers, quiet);
          const live = outlets.filter((x) => !x.settled);
          assert.equal(buffers.total, live.reduce((n, x) => n + x.queued, 0));
          assert.ok(buffers.aboveFloors <= buffers.aboveFloorCap);
          for (const x of live) assert.ok(x.queued <= 2_000);
        }
      }),
    );
  });
});
