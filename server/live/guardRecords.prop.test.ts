import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { GuardRecords, NAME_BYTES, RECORD_BYTES, RECORD_MS, RECORDS_MAX_BYTES, type LiveFacts, type RelayRecord } from "./guard.ts";

/**
 * The packed records against a plain list with the same bound, ages,
 * evictions and lost records (LIVE-ASTRA-08): after each step `checkLive()`,
 * `saw()` and `names` answer as the list does. Records carry numbers for
 * many subscriptions, so a few fill the 128 KiB and every record that
 * comes after pushes older ones out, and a few are past the bound alone or
 * hold a value past 32 bits.
 */

type Plain = { time: number; from: number; numbers: Map<number, number>; changed: Set<string>; took: Set<string>; charge: number };

/** The records as a list, read the way the guard's rules read: nothing packed, nothing indexed. */
class PlainRecords {
  readonly list: Plain[] = [];
  readonly lost = new Map<number, number>();
  bytes = 0;
  readonly #now: () => number;
  constructor(now: () => number) {
    this.#now = now;
  }
  meet(sub: number, last: number): void {
    this.lost.set(sub, Math.max(this.lost.get(sub) ?? 0, last));
  }
  leave(sub: number): void {
    this.lost.delete(sub);
  }
  #lose(sub: number, n: number): void {
    if (this.lost.has(sub)) this.lost.set(sub, Math.max(this.lost.get(sub)!, n));
  }
  #drop(): void {
    const r = this.list.shift()!;
    for (const [sub, n] of r.numbers) this.#lose(sub, n);
    this.bytes -= r.charge;
  }
  age(): void {
    while (this.list.length > 0 && this.list[0]!.time < this.#now() - RECORD_MS) this.#drop();
  }
  record(relay: RelayRecord): void {
    this.age();
    const changed = new Set(relay.changed);
    const took = new Set(relay.took);
    const charge = RECORD_BYTES + NAME_BYTES * (relay.numbers.length + changed.size + took.size);
    const fits = (v: number) => Number.isInteger(v) && v >= 0 && v < 2 ** 32;
    if (charge > RECORDS_MAX_BYTES || !fits(relay.from) || !relay.numbers.every(([sub, n]) => fits(sub) && fits(n))) {
      for (const [sub, n] of relay.numbers) this.#lose(sub, n);
      return;
    }
    while (this.list.length > 0 && this.bytes + charge > RECORDS_MAX_BYTES) this.#drop();
    this.list.push({ time: this.#now(), from: relay.from, numbers: new Map(relay.numbers), changed, took, charge });
    this.bytes += charge;
  }
  #kept(sub: number, seen: number): boolean {
    const lost = this.lost.get(sub);
    return lost !== undefined && seen >= lost;
  }
  checkLive(edit: LiveFacts): "pass" | "waiting" {
    if (edit.seen >= edit.last) return "pass";
    this.age();
    if (!this.#kept(edit.sub, edit.seen)) return "waiting";
    for (const r of this.list) {
      if (r.from === edit.from) continue;
      const n = r.numbers.get(edit.sub);
      if (n === undefined || n <= edit.seen) continue;
      if (edit.took.some((doc) => r.changed.has(doc))) return "waiting";
      if (edit.docs.some((doc) => r.took.has(doc))) return "waiting";
    }
    return "pass";
  }
  saw(sub: number, from: number, seen: number, upTo: number): boolean {
    if (seen >= upTo) return true;
    this.age();
    if (!this.#kept(sub, seen)) return false;
    return this.list.every((r) => {
      const n = r.numbers.get(sub);
      return n === undefined || n <= seen || n > upTo || r.from === from;
    });
  }
  get names(): number {
    this.age();
    return new Set(this.list.flatMap((r) => [...r.changed, ...r.took])).size;
  }
}

const DOCS = ["body", "s1", "s2", "s3", "s4", "s5"];
const SUBS = [1, 2, 3];
const doc = fc.constantFrom(...DOCS);

type Step =
  | { kind: "record"; from: number; subs: number[]; filler: number; changed: string[]; took: string[]; wide: boolean }
  | { kind: "meet"; sub: number; last: number }
  | { kind: "leave"; sub: number }
  | { kind: "later"; ms: number }
  | { kind: "ask"; sub: number; from: number; back: number; ahead: number; docs: string[]; took: string[] };

const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("record" as const),
      from: fc.nat({ max: 4 }),
      subs: fc.subarray(SUBS),
      // Numbers for subscriptions no step asks of, so a few records fill the bound, and now and then one past it alone.
      filler: fc.oneof({ weight: 6, arbitrary: fc.nat({ max: 5_000 }) }, { weight: 1, arbitrary: fc.integer({ min: 16_000, max: 17_000 }) }),
      changed: fc.subarray(DOCS),
      took: fc.subarray(DOCS),
      wide: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("meet" as const), sub: fc.constantFrom(...SUBS), last: fc.nat({ max: 40 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("leave" as const), sub: fc.constantFrom(...SUBS) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("later" as const), ms: fc.oneof(fc.nat({ max: 5_000 }), fc.integer({ min: RECORD_MS - 3_000, max: RECORD_MS + 3_000 })) }) },
  {
    weight: 6,
    arbitrary: fc.record({ kind: fc.constant("ask" as const), sub: fc.constantFrom(...SUBS), from: fc.nat({ max: 4 }), back: fc.nat({ max: 30 }), ahead: fc.nat({ max: 3 }), docs: fc.array(doc, { maxLength: 3 }), took: fc.array(doc, { maxLength: 2 }) }),
  },
);

test("the packed records answer as a plain list with the same bound, ages, evictions and lost records", () => {
  holds(
    fc.property(fc.array(step, { minLength: 1, maxLength: 120, size: "max" }), (steps) => {
      let now = 1_000;
      const packed = new GuardRecords(() => now);
      const plain = new PlainRecords(() => now);
      const last = new Map<number, number>(SUBS.map((sub) => [sub, 0]));
      for (const sub of SUBS) {
        packed.meet(sub, 0);
        plain.meet(sub, 0);
      }
      const log: string[] = [];
      for (const s of steps) {
        log.push(JSON.stringify(s));
        if (s.kind === "record") {
          const numbers: Array<[number, number]> = s.subs.map((sub) => {
            const n = last.get(sub)! + 1;
            last.set(sub, n);
            return [sub, s.wide ? 2 ** 32 + n : n];
          });
          for (let i = 0; i < s.filler; i++) numbers.push([100 + i, 1]);
          const relay = { from: s.from, numbers, changed: s.changed, took: s.took };
          packed.record(relay);
          plain.record(relay);
        } else if (s.kind === "meet") {
          packed.meet(s.sub, s.last);
          plain.meet(s.sub, s.last);
        } else if (s.kind === "leave") {
          packed.leave(s.sub);
          plain.leave(s.sub);
        } else if (s.kind === "later") {
          now += s.ms;
        } else {
          const top = last.get(s.sub)!;
          const seen = Math.max(0, top - s.back);
          const edit = { sub: s.sub, from: s.from, seen, last: top + s.ahead, docs: s.docs, took: s.took };
          assert.equal(packed.checkLive(edit), plain.checkLive(edit), `checkLive ${JSON.stringify(edit)}\n${log.join("\n")}`);
          assert.equal(packed.saw(s.sub, s.from, seen, top), plain.saw(s.sub, s.from, seen, top), `saw\n${log.join("\n")}`);
        }
        assert.equal(packed.names, plain.names, `names\n${log.join("\n")}`);
        assert.equal(packed.bytes, plain.bytes, `bytes\n${log.join("\n")}`);
        assert.ok(packed.slots <= DOCS.length, `${packed.slots} index slots for ${DOCS.length} names`);
      }
    }),
    200,
  );
});
