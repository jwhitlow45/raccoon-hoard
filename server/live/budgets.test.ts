import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import fc from "fast-check";
import type { WebSocket } from "ws";
import { CLOSE, EDIT_BYTES_RATE, EDIT_RATE, FRAME_RATE, MAX_FRAME_BYTES, OTHER_RATE, RECEIVED_BYTES, SEND_BUFFER, SOCKET_CAPS } from "#shared/live/limits.ts";
import { ALLOWANCE, Allowances, EditGate, RateGate, ReceivedAcross, ReceivedBytes, TokenBucket } from "./budgets.ts";
import { deliver, LatestAnswer, queue, SendBuffers, type Outlet } from "./deliver.ts";
import { SeatRegistry, type Seat } from "./registry.ts";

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
  /** The seat taken, failing the test when a cap refused it. */
  const seat = (taken: ReturnType<SeatRegistry["take"]>): Seat => {
    assert.ok(!("refused" in taken), `refused for the ${"refused" in taken ? taken.refused : ""} cap`);
    return taken;
  };

  test("8 a session, 16 an address and the server's total, each refusing the next by name, and a release giving back the seat once", () => {
    const r = new SeatRegistry();
    const seats = Array.from({ length: SOCKET_CAPS.perSession }, (_, i) => seat(r.take(fields("s1", `a${i}`, "acc1"))));
    assert.deepEqual(r.take(fields("s1", "a99", "acc1")), { refused: "session" });
    r.release(seats[0]!);
    r.release(seats[0]!);
    assert.equal(r.sessionCount("s1"), 7);
    seat(r.take(fields("s1", "a99", "acc1")));
    for (let i = 0; i < SOCKET_CAPS.perAddress; i++) seat(r.take(fields(`s${i + 10}`, "shared", `acc${i}`)));
    assert.deepEqual(r.take(fields("s99", "shared", "acc99")), { refused: "address" });
    const small = new SeatRegistry({ total: 3 });
    for (let i = 0; i < 3; i++) seat(small.take(fields(`s${i}`, `a${i}`, `acc${i}`)));
    assert.deepEqual(small.take(fields("s9", "a9", "acc9")), { refused: "server" });
  });

  test("32 an account across its sessions and addresses, then the account's cap refuses, and the person's own caps are named first", () => {
    assert.equal(SOCKET_CAPS.perAccount, 32);
    const r = new SeatRegistry();
    for (let i = 0; i < SOCKET_CAPS.perAccount; i++) seat(r.take(fields(`s${Math.floor(i / 8)}`, `a${i % 3}`, "acc1")));
    assert.equal(r.accountCount("acc1"), 32);
    assert.deepEqual(r.take(fields("s9", "a9", "acc1")), { refused: "account" });
    seat(r.take(fields("s9", "a9", "acc2")));
    assert.deepEqual(r.take(fields("s0", "a9", "acc1")), { refused: "session" }, "a full session is named before the account");
    const full = new SeatRegistry({ perAddress: 1, total: 1 });
    seat(full.take(fields("s1", "a1", "acc1")));
    assert.deepEqual(full.take(fields("s2", "a1", "acc2")), { refused: "address" }, "the address before the server");
  });

  test("the floors: a new account past the count is refused as the server's, and one already holding floors is not", () => {
    const r = new SeatRegistry({ floorAccounts: 2 });
    const first = seat(r.take(fields("s1", "a1", "acc1")));
    seat(r.take(fields("s2", "a2", "acc2")));
    assert.deepEqual(r.take(fields("s3", "a3", "acc3")), { refused: "server" });
    seat(r.take(fields("s1", "a1", "acc1")));
    r.release(first);
    assert.equal(r.floorAccounts, 2, "acc1 holds its floors while a seat of it stays");
    assert.deepEqual(r.take(fields("s3", "a3", "acc3")), { refused: "server" });
  });

  test("ending a session ends each of its seats, once, and tells a seat's socket when it has one", () => {
    const r = new SeatRegistry();
    const a = seat(r.take(fields("s1", "a1", "acc1")));
    const b = seat(r.take(fields("s1", "a1", "acc1", "c2")));
    const other = seat(r.take(fields("s2", "a1", "acc1")));
    let told = 0;
    a.onEnded = () => told++;
    assert.equal(r.endSessions(["s1"]), 2);
    r.endSessions(["s1"]);
    assert.equal(told, 1);
    assert.ok(a.ended && b.ended && !other.ended);
  });

  test("a campaign's seats, every account's, and no other campaign's", () => {
    const r = new SeatRegistry();
    const mine = seat(r.take(fields("s1", "a1", "acc1", "c1")));
    const theirs = seat(r.take(fields("s2", "a1", "acc2", "c1")));
    r.take(fields("s3", "a1", "acc1", "c2"));
    assert.deepEqual(r.seatsOf("c1"), [mine, theirs]);
    r.release(mine);
    assert.deepEqual(r.seatsOf("c1"), [theirs]);
  });

  test("taking and releasing seats at random keeps every count equal to the seats held, and names a cap only when it is full", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.boolean(), fc.nat(5), fc.nat(5), fc.nat(5), fc.nat(9)), { maxLength: 300 }), (steps) => {
        const caps = { perSession: 3, perAccount: 5, perAddress: 4, total: 10, floorAccounts: 4 };
        const r = new SeatRegistry(caps);
        const held: Seat[] = [];
        for (const [take, s, a, acc, pick] of steps) {
          if (take) {
            const taken = r.take(fields(`s${s}`, `a${a}`, `acc${acc}`));
            if ("refused" in taken) {
              const full = {
                session: r.sessionCount(`s${s}`) >= caps.perSession,
                account: r.accountCount(`acc${acc}`) >= caps.perAccount,
                address: r.addressCount(`a${a}`) >= caps.perAddress,
                server: r.total >= caps.total || (r.accountCount(`acc${acc}`) === 0 && r.floorAccounts >= caps.floorAccounts),
              };
              const order = ["session", "account", "address", "server"] as const;
              assert.equal(taken.refused, order.find((cap) => full[cap]), "the first full cap, in the person's own order, is named");
            } else held.push(taken);
          } else if (held.length > 0) {
            r.release(held.splice(pick % held.length, 1)[0]!);
          }
          assert.equal(r.total, held.length);
          assert.ok(r.total <= 10);
          for (let i = 0; i <= 5; i++) {
            assert.equal(r.sessionCount(`s${i}`), held.filter((h) => h.session === `s${i}`).length);
            assert.equal(r.accountCount(`acc${i}`), held.filter((h) => h.account === `acc${i}`).length);
            assert.ok(r.sessionCount(`s${i}`) <= 3 && r.addressCount(`a${i}`) <= 4 && r.accountCount(`acc${i}`) <= 5);
          }
          assert.equal(r.floorAccounts, new Set(held.map((h) => h.account)).size);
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
  return { id: `o${++nextOutlet}`, account, session, address, ws: new FakeWs() as unknown as WebSocket & FakeWs, queued: 0, settled: false, closing: false, closedWith: null };
}

/** Whether the socket was ended at once for its queued bytes, as an overload ends it. */
const overloaded = (o: Outlet) => o.closedWith === CLOSE.overloaded && (o.ws as unknown as FakeWs).terminated;

const quiet = { warn: () => undefined };

describe("the send buffer", () => {
  const KIB = 1024;
  const MIB = 1024 * KIB;

  test("the shares are 8 MiB a socket, 10 a session and 12 an address, under what one account can reach above the floors", () => {
    assert.deepEqual([SEND_BUFFER.socket, SEND_BUFFER.session, SEND_BUFFER.address].map((b) => b / MIB), [8, 10, 12]);
    const reach = SEND_BUFFER.server - SEND_BUFFER.floor * SOCKET_CAPS.floorAccounts + SEND_BUFFER.floor;
    assert.ok(SEND_BUFFER.address < reach, `12 MiB under ${reach / MIB} MiB, so a share acts before the server's cap`);
  });

  test("a message past the socket's share ends that socket at once, logged 1013, its bytes out of the counts", () => {
    const buffers = new SendBuffers({ server: 1024 * MIB, perMessage: 0 });
    const o = outlet("a");
    for (let i = 0; i < 8; i++) assert.ok(queue(o, Buffer.alloc(MIB), buffers, quiet), `MiB ${i}`);
    assert.equal(queue(o, Buffer.alloc(1), buffers, quiet), false);
    assert.ok(overloaded(o), "ended with no close frame, 1013 its code");
    assert.equal((o.ws as unknown as FakeWs).closedWith, null, "no close frame waits behind its unread bytes");
    assert.equal(o.queued, 0);
    assert.equal(buffers.total, 0);
  });

  test("past the session's or the address's share the largest holder inside it closes, not the socket being sent to", () => {
    const session = new SendBuffers({ server: 1024 * MIB, perMessage: 0 });
    const big = outlet("a", "s", "x1");
    const sender = outlet("a", "s", "x2");
    assert.ok(queue(big, Buffer.alloc(6 * MIB), session, quiet));
    assert.ok(queue(sender, Buffer.alloc(4 * MIB), session, quiet));
    assert.ok(queue(sender, Buffer.alloc(MIB), session, quiet), "the message goes");
    assert.ok(overloaded(big) && !sender.closing);
    assert.equal(sender.queued, 5 * MIB);

    const address = new SendBuffers({ server: 1024 * MIB, perMessage: 0 });
    const [first, second, third] = [outlet("a", "s1", "x"), outlet("b", "s2", "x"), outlet("c", "s3", "x")];
    assert.ok(queue(first, Buffer.alloc(5 * MIB), address, quiet));
    assert.ok(queue(second, Buffer.alloc(4 * MIB), address, quiet));
    assert.ok(queue(third, Buffer.alloc(3 * MIB), address, quiet));
    assert.ok(queue(third, Buffer.alloc(MIB), address, quiet));
    assert.ok(overloaded(first) && !second.closing && !third.closing);
  });

  test("past a share, a socket whose account is inside its floor never closes, even holding the most", () => {
    // A fixed clock, as its neighbors have: with the real one, a millisecond between two queues makes the sender's the
    // queue that moved longest ago, and it closes in place of the one this test means (ROOMS-OPUS-22).
    const buffers = new SendBuffers({ address: MIB, server: 1024 * MIB, perMessage: 0 }, () => 0);
    const inside = outlet("p", "ps", "x");
    const many = Array.from({ length: 8 }, (_, i) => outlet("q", `qs${i}`, "x"));
    assert.ok(queue(inside, Buffer.alloc(120 * KIB), buffers, quiet));
    for (const o of many) assert.ok(queue(o, Buffer.alloc(100 * KIB), buffers, quiet));
    assert.ok(queue(many[0]!, Buffer.alloc(150 * KIB), buffers, quiet));
    assert.ok(!inside.closing, "120 KiB, the most, but inside its account's 128 KiB floor");
    assert.equal(many.filter((o) => overloaded(o)).length, 1);
  });

  test("a message past a share alone, with nothing inside it to free, closes its own socket", () => {
    const buffers = new SendBuffers({ server: 1024 * MIB, perMessage: 0 });
    const o = outlet("a");
    assert.equal(queue(o, Buffer.alloc(9 * MIB), buffers, quiet), false);
    assert.ok(overloaded(o));
  });

  test("at the server's cap the socket of the account furthest above its floor closes 1013, whoever is sent to, and the overload is logged", () => {
    const lines: Array<Record<string, unknown>> = [];
    const buffers = new SendBuffers({ server: 2 * MIB + 4 * 128 * KIB, floorAccounts: 4, perMessage: 0 });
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
    assert.ok(overloaded(big));
    assert.ok(!middle.closing);
    assert.deepEqual(lines, [{ cap: "queued", bytes: 1536 * KIB + 640 * KIB + 128 * KIB, accountId: "big", socketId: big.id }]);
    assert.equal(middle.queued, 896 * KIB);
  });

  test("of the account furthest above its floor, the socket whose queue has not moved for longest closes, the one holding the most on a tie", () => {
    let clock = 0;
    const buffers = new SendBuffers({ server: 2 * MIB + 4 * 128 * KIB, floorAccounts: 4, perMessage: 0 }, () => clock);
    const less = outlet("big", "s1");
    const most = outlet("big", "s2");
    const other = outlet("other");
    assert.ok(queue(less, Buffer.alloc(640 * KIB), buffers, quiet));
    assert.ok(queue(most, Buffer.alloc(1024 * KIB), buffers, quiet));
    assert.ok(queue(other, Buffer.alloc(768 * KIB), buffers, quiet));
    assert.ok(overloaded(most), "both queues started at once, and the larger goes");
    assert.ok(!less.closing && !other.closing);

    const moving = new SendBuffers({ server: 2 * MIB + 4 * 128 * KIB, floorAccounts: 4, perMessage: 0 }, () => clock);
    const stalled = outlet("big", "s3");
    const reading = outlet("big", "s4");
    const third = outlet("other");
    assert.ok(queue(stalled, Buffer.alloc(640 * KIB), moving, quiet));
    clock = 1_000;
    assert.ok(queue(reading, Buffer.alloc(1100 * KIB), moving, quiet));
    clock = 2_000;
    // The larger tab reads: part of its `opened` reached the kernel, so its queue moved after the other's last did.
    moving.written(reading, 64 * KIB);
    assert.ok(queue(third, Buffer.alloc(768 * KIB), moving, quiet));
    assert.ok(overloaded(stalled), "the queue that stopped moving goes, though it holds less");
    assert.ok(!reading.closing && !third.closing);
  });

  test("past the address's share the socket whose queue has not moved for longest closes, not the largest one still reading", () => {
    let clock = 0;
    const buffers = new SendBuffers({ server: 1024 * MIB, perMessage: 0 }, () => clock);
    const [stalled, reading, sender] = [outlet("a", "s1", "x"), outlet("b", "s2", "x"), outlet("c", "s3", "x")];
    assert.ok(queue(stalled, Buffer.alloc(3 * MIB), buffers, quiet));
    clock = 1_000;
    assert.ok(queue(reading, Buffer.alloc(6 * MIB), buffers, quiet));
    clock = 3_000;
    buffers.written(reading, MIB);
    assert.ok(queue(sender, Buffer.alloc(3 * MIB), buffers, quiet));
    clock = 4_000;
    assert.ok(queue(sender, Buffer.alloc(2 * MIB), buffers, quiet), "the message goes");
    assert.ok(overloaded(stalled), "the stalled tab closes, its queue unmoved since its first byte");
    assert.ok(!reading.closing && !sender.closing, "the tab partway through its large answer stays");
  });

  test("an empty queue never pays for a share, though it last moved before every other, so the socket holding the bytes closes (ROOMS-ASTRA-03)", () => {
    let clock = 0;
    const buffers = new SendBuffers({ server: 1024 * MIB, perMessage: 0 }, () => clock);
    const [sender, holder] = [outlet("a", "s", "x1"), outlet("a", "s", "x2")];
    assert.ok(queue(sender, Buffer.alloc(MIB), buffers, quiet));
    clock = 1_000;
    buffers.written(sender, MIB);
    clock = 2_000;
    assert.ok(queue(holder, Buffer.alloc(7 * MIB), buffers, quiet));
    clock = 3_000;
    assert.ok(queue(sender, Buffer.alloc(4 * MIB), buffers, quiet), "the message goes, past the session's 10 MiB with the other's");
    assert.ok(overloaded(holder), "the socket holding 7 MiB closes");
    assert.ok(!sender.closing, "never the empty one being sent to");
    assert.equal(sender.queued, 4 * MIB);
  });

  test("a message that alone passes the room above the floors closes its own socket, never one inside its floor", () => {
    const buffers = new SendBuffers({ server: 2 * 128 * KIB + 256 * KIB, floorAccounts: 2, perMessage: 0 });
    const inside = outlet("inside");
    const sender = outlet("sender");
    assert.ok(queue(inside, Buffer.alloc(100 * KIB), buffers, quiet));
    assert.equal(queue(sender, Buffer.alloc(600 * KIB), buffers, quiet), false);
    assert.ok(overloaded(sender));
    assert.ok(!inside.closing);
    assert.equal(buffers.total, 100 * KIB, "the server's cap held");
  });

  test("an account inside its floor is always admitted, whatever the others hold", () => {
    const buffers = new SendBuffers({ server: MIB + 2 * 128 * KIB, floorAccounts: 2, perMessage: 0 });
    const hog = outlet("hog");
    assert.ok(queue(hog, Buffer.alloc(MIB + 128 * KIB), buffers, quiet));
    const small = outlet("small");
    for (let i = 0; i < 128; i++) assert.ok(queue(small, Buffer.alloc(KIB), buffers, quiet), `the floor's KiB ${i}`);
    assert.ok(!small.closing);
  });

  test("bytes written to the kernel leave the counts, a closed socket's all at once, and a late write callback changes nothing", () => {
    const buffers = new SendBuffers({ perMessage: 0 });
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

  test("each queued message counts its bytes and the fixed cost it holds beside them, added and taken off alike", () => {
    assert.equal(SEND_BUFFER.perMessage, 512);
    const buffers = new SendBuffers();
    const o = outlet("a");
    assert.ok(deliver(o, { t: "pong" }, buffers, quiet));
    assert.equal(buffers.total, 12 + SEND_BUFFER.perMessage, "a pong's 12 bytes and the cost");
    queue(o, Buffer.alloc(1000), buffers, quiet);
    assert.equal(o.queued, 12 + 1000 + 2 * SEND_BUFFER.perMessage);
    (o.ws as unknown as FakeWs).pending.shift()!();
    assert.equal(buffers.total, 1000 + SEND_BUFFER.perMessage);
    (o.ws as unknown as FakeWs).flush();
    assert.equal(buffers.total, 0);
    assert.equal(o.queued, 0);
    // A stalled reader of small messages meets its share at the memory they hold, not at their bytes alone.
    const small = outlet("b");
    let sent = 0;
    while (deliver(small, { t: "pong" }, buffers, quiet)) sent++;
    assert.equal(sent, Math.floor(SEND_BUFFER.socket / (12 + SEND_BUFFER.perMessage)));
    assert.ok(overloaded(small));
  });

  test("deliver encodes JSON from the socket's own message and skips a closing socket", () => {
    const buffers = new SendBuffers();
    const o = outlet("a");
    assert.ok(deliver(o, { t: "pong" }, buffers, quiet));
    assert.equal((o.ws as unknown as FakeWs).sent[0]!.toString("utf8"), '{"t":"pong"}');
    o.closing = true;
    assert.equal(deliver(o, { t: "pong" }, buffers, quiet), false);
  });

  /**
   * Random sends and kernel writes, with these invariants after every step:
   * the counts equal the bytes each socket holds, the room above the floors
   * and every share hold, and a send to one socket never closes another
   * whose account was inside its floor.
   */
  test("at random, the counts stay exact, the shares and the cap hold, and no socket inside its floor pays for another's send", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(6), fc.integer({ min: 1, max: 600 }), fc.boolean()), { maxLength: 200 }), (steps) => {
        const limits = { socket: 2_000, session: 3_000, address: 4_000, server: 2_000 + 8 * 100, floor: 100, perMessage: 20, floorAccounts: 8 };
        const buffers = new SendBuffers(limits);
        const outlets = Array.from({ length: 7 }, (_, i) => outlet(`acc${i % 4}`, `s${i % 5}`, `x${i % 3}`));
        const live = () => outlets.filter((x) => !x.settled);
        const held = (key: (x: Outlet) => string, value: string) => live().filter((x) => key(x) === value).reduce((n, x) => n + x.queued, 0);
        for (const [pick, size, flush] of steps) {
          const o = outlets[pick]!;
          if (flush) (o.ws as unknown as FakeWs).flush();
          else if (!o.closing) {
            const inside = new Set(outlets.filter((x) => !x.closing && held((y) => y.account, x.account) <= limits.floor));
            queue(o, Buffer.alloc(size), buffers, quiet);
            for (const x of inside) assert.ok(x === o || !x.closing, "a socket inside its floor closed for another's send");
          }
          assert.equal(buffers.total, live().reduce((n, x) => n + x.queued, 0));
          assert.ok(buffers.aboveFloors <= buffers.aboveFloorCap);
          for (const x of live()) {
            assert.ok(x.queued <= limits.socket);
            assert.ok(held((y) => y.session, x.session) <= limits.session);
            assert.ok(held((y) => y.address, x.address) <= limits.address);
          }
        }
      }),
    );
  });
});

describe("answers to the peer's pings", () => {
  /** Each answer queued, and the call that says it was written. */
  function answering(queues = () => true) {
    const sent: Array<{ ping: string; written: () => void }> = [];
    const answers = new LatestAnswer<string>((ping, written) => {
      if (!queues()) return false;
      sent.push({ ping, written });
      return true;
    });
    return { answers, sent };
  }

  test("one answer is on its way at a time, and once it is written the latest ping that came meanwhile is answered", () => {
    const { answers, sent } = answering();
    for (const ping of ["1", "2", "3", "4"]) answers.answer(ping);
    assert.deepEqual(sent.map((a) => a.ping), ["1"], "a peer that pings and never reads holds one answer");
    sent[0]!.written();
    assert.deepEqual(sent.map((a) => a.ping), ["1", "4"], "the last ping of the burst gets its answer, the ones between none");
    sent[1]!.written();
    assert.equal(sent.length, 2, "nothing waits");
    answers.answer("5");
    assert.deepEqual(sent.map((a) => a.ping), ["1", "4", "5"], "with nothing on its way a ping is answered at once");
  });

  test("an answer the socket does not queue, as when it closes, leaves nothing on its way or waiting", () => {
    let open = true;
    const { answers, sent } = answering(() => open);
    answers.answer("1");
    answers.answer("2");
    open = false;
    sent[0]!.written();
    assert.equal(sent.length, 1);
    open = true;
    answers.answer("3");
    assert.deepEqual(sent.map((a) => a.ping), ["1", "3"], "nothing stayed on its way, and the ping that waited was let go");
  });

  test("an answer written at once, inside its own send, lets the next ping go at once too", () => {
    const sent: string[] = [];
    const answers = new LatestAnswer<string>((ping, written) => {
      sent.push(ping);
      written();
      return true;
    });
    answers.answer("1");
    answers.answer("2");
    assert.deepEqual(sent, ["1", "2"]);
  });
});

describe("received bytes across the server", () => {
  test("only what each socket holds above its floor counts, and a socket holding nothing above its floor is never the one past the cap", () => {
    const across = new ReceivedAcross({ floor: 8, cap: 20 });
    across.moved(0, 8);
    assert.equal(across.total, 0, "a socket within its floor counts nothing");
    across.moved(8, 18);
    across.moved(0, 18);
    assert.equal(across.total, 20);
    assert.equal(across.past(18), false, "at the cap, not past it");
    across.moved(0, 9);
    assert.equal(across.total, 21);
    assert.equal(across.past(9), true, "the socket whose bytes took it past");
    assert.equal(across.past(8), false, "a socket at its floor holds none of it");
    across.moved(9, 0);
    assert.equal(across.total, 20, "its bytes come back");
    across.moved(18, 3);
    across.moved(18, 0);
    assert.equal(across.total, 0);
  });

  test("a socket counts from its last whole message, and one with bytes behind it keeps their whole network read", () => {
    const across = new ReceivedAcross({ floor: 0, cap: 1000 });
    const r = new ReceivedBytes(across, 100, () => false);
    r.read(30);
    r.read(50);
    assert.deepEqual([r.count, r.held, across.total], [80, 80, 80]);
    r.message(20);
    assert.deepEqual([r.count, r.held, across.total], [20, 50, 50], "20 bytes ahead, in the read of 50 they came in");
    r.read(10);
    assert.deepEqual([r.count, r.held], [30, 60]);
    r.message(0);
    assert.deepEqual([r.count, r.held, across.total], [0, 0, 0], "nothing ahead keeps nothing");
    r.read(100);
    assert.equal(r.past(), null, "at its bound, not past it");
    r.read(1);
    assert.equal(r.past(), "socket");
  });

  test("a pong that answers the server's ping comes off the count, never below nothing, and the read it kept stays kept", () => {
    const across = new ReceivedAcross({ floor: 0, cap: 1000 });
    const r = new ReceivedBytes(across, 100, () => false);
    r.read(40);
    r.message(10);
    r.pong(14);
    assert.deepEqual([r.count, r.held, across.total], [0, 30, 30]);
    r.pong(14);
    assert.deepEqual([r.count, r.held, across.total], [0, 30, 30]);
  });

  test("past the server's cap a socket keeping bytes above its floor is past, one at its floor never is, and a socket ending gives back all it kept", () => {
    const across = new ReceivedAcross({ floor: 8, cap: 20 });
    let closing = false;
    const a = new ReceivedBytes(across, 1000, () => closing);
    const b = new ReceivedBytes(across, 1000, () => false);
    const c = new ReceivedBytes(across, 1000, () => false);
    a.read(18);
    b.read(18);
    c.read(8);
    assert.equal(b.past(), null, "at the cap, not past it");
    b.read(1);
    assert.deepEqual([b.past(), c.past()], ["server", null]);
    closing = true;
    a.read(5);
    assert.deepEqual([a.count, a.held, across.total], [0, 0, 11], "a closing socket counts nothing, what it kept given back");
    b.end();
    assert.equal(across.total, 0);
  });

  test("the floor and the cap hold 400 sockets within the memory table's 28.1 MiB of received bytes", () => {
    const across = new ReceivedAcross();
    assert.ok((SOCKET_CAPS.total * across.floor + across.cap) / (1024 * 1024) <= 28.1);
    assert.equal(RECEIVED_BYTES, 2 * MAX_FRAME_BYTES);
    // One account's 32 sockets, each at its bound and keeping the network read of an unfinished frame, hold this much
    // above their floors: under a quarter of the cap.
    const kept = RECEIVED_BYTES + MAX_FRAME_BYTES - 1;
    const bytes = new ReceivedBytes(across, RECEIVED_BYTES, () => false);
    bytes.read(MAX_FRAME_BYTES);
    bytes.message(1);
    bytes.read(RECEIVED_BYTES - 1);
    assert.deepEqual([bytes.past(), bytes.held], [null, kept], "a socket at its bound keeps its bound and one read more");
    bytes.end();
    assert.ok(SOCKET_CAPS.perAccount * (kept - across.floor) < across.cap / 4);
  });
});

describe("the edit rates and the allowance", () => {
  test("edits past 60 at once or 20 a second are dropped, and so are bytes past 8 MiB at once or 1 MiB a second, each counted once an edit", () => {
    const gate = new EditGate(0);
    const verdicts = Array.from({ length: 61 }, () => gate.edit(0));
    assert.deepEqual([verdicts.filter((v) => v === "ok").length, verdicts.at(-1)], [60, "drop"]);
    assert.equal(gate.edit(50), "ok", "a twentieth of a second gives one more");
    const bytes = new EditGate(0);
    assert.equal(bytes.bytes(0, EDIT_BYTES_RATE.burst), "ok", "one joined edit of 8 MiB");
    assert.equal(bytes.bytes(0, 1), "drop");
    assert.equal(bytes.bytes(1_000, EDIT_BYTES_RATE.perSec), "ok", "a second later, a MiB more");
  });

  test("three times the edit rate for 10 seconds is abuse, and three times its bytes too", () => {
    for (const [perSecond, size] of [
      [3.5 * EDIT_RATE.perSec, 10],
      [4, EDIT_BYTES_RATE.perSec],
    ] as const) {
      const gate = new EditGate(0);
      let abusedAt: number | null = null;
      for (let ms = 0; ms < 12_000 && abusedAt === null; ms += Math.floor(1000 / perSecond)) if (gate.edit(ms) === "abuse" || gate.bytes(ms, size) === "abuse") abusedAt = ms;
      assert.ok(abusedAt !== null && abusedAt >= 10_000 && abusedAt < 11_500, `${perSecond} edits a second of ${size} bytes: ${abusedAt}`);
    }
  });

  test("a joined edit's bytes take the byte rate's bucket alone, since its pieces counted toward abuse as they came (OPUS-5)", () => {
    const pieces = new EditGate(0);
    let cut: number | null = null;
    for (let ms = 0; ms < 12_000 && cut === null; ms += 250) if (pieces.pieceBytes(ms, EDIT_BYTES_RATE.perSec) === "abuse") cut = ms;
    assert.ok(cut !== null && cut >= 10_000, `four times the byte rate in pieces, cut at ${cut}`);
    const joined = new EditGate(0);
    for (let ms = 0; ms < 12_000; ms += 250) assert.notEqual(joined.joinedBytes(ms, EDIT_BYTES_RATE.perSec), "abuse");
    assert.equal(joined.joinedBytes(12_000, EDIT_BYTES_RATE.burst), "drop", "and the bucket still holds the rate");
  });

  test("an account's spent allowance goes once it is whole again, swept as another account first spends (OPUS-8)", () => {
    let now = 0;
    const allowances = new Allowances(() => now);
    allowances.charge("a", 100);
    assert.equal(allowances.spending, 1);
    now = 1_000;
    allowances.charge("b", 100);
    assert.equal(allowances.spending, 1, "a, whole again, is gone");
  });

  test("an edit gate is as new once its buckets are full, the second under way counts nothing and no streak of abuse runs (OPUS-8)", () => {
    const gate = new EditGate(0);
    assert.ok(gate.idle(0));
    gate.edit(0);
    assert.ok(!gate.idle(0), "an edit it still counts");
    assert.ok(gate.idle(1_000), "its bucket full again");
    for (let ms = 1_000; ms < 2_000; ms += 10) gate.bytes(ms, EDIT_BYTES_RATE.perSec);
    assert.ok(!gate.idle(5_000), "its bytes' bucket still filling");
    assert.ok(gate.idle(12_000));
    const streak = new EditGate(0);
    for (let ms = 0; ms < 3_000; ms += 10) streak.pieceBytes(ms, EDIT_BYTES_RATE.perSec / 20);
    assert.ok(!streak.idle(3_500), "a streak past three times the rate still running, though no bucket was taken");
    assert.ok(streak.idle(5_000));
    const pieces = new EditGate(0);
    pieces.pieceBytes(100, EDIT_BYTES_RATE.perSec);
    assert.ok(!pieces.idle(900), "a piece counted in the second under way, though no bucket was taken (SOCKET-ASTRA-04, FABLE-17)");
    assert.ok(pieces.idle(1_000));
  });

  test("an account's allowance holds 10 seconds, takes what each edit cost, refills by 0.2 seconds a second, and names the seconds until it is at zero again", () => {
    let now = 0;
    const allowances = new Allowances(() => now);
    assert.equal(allowances.left("a"), ALLOWANCE.ms);
    assert.equal(allowances.retry("a"), 0);
    allowances.charge("a", 10_500);
    assert.equal(allowances.left("a"), -500, "one edit overdraws it");
    assert.equal(allowances.retry("a"), 3, "500 ms at 200 a second, up to the next whole second");
    assert.equal(allowances.left("b"), ALLOWANCE.ms, "each account its own");
    now += 2_500;
    assert.equal(allowances.left("a"), 0);
    assert.equal(allowances.retry("a"), 0, "at zero the next edit goes");
    now += 60_000;
    assert.equal(allowances.left("a"), ALLOWANCE.ms, "never past its 10 seconds");
    allowances.charge("a", 1);
    assert.equal(allowances.left("a"), ALLOWANCE.ms - 1);
  });

  test("a clock that moves back refills nothing", () => {
    let now = 5_000;
    const allowances = new Allowances(() => now);
    allowances.charge("a", 11_000);
    now = 1_000;
    assert.equal(allowances.left("a"), -1_000);
  });
});
