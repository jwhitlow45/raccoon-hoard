import { ABUSE_MS, ABUSE_TIMES, RECEIVED_ACROSS, type Rate } from "#shared/live/limits.ts";

/**
 * The counters behind the socket's rates (docs/design/m5-coediting.md,
 * section 7): token buckets, and the tracker that turns a socket sending
 * three times a rate for 10 seconds into a `4008` close. Each takes a
 * clock, so a test drives time by hand, and none keeps a timer: time is
 * read when a frame comes.
 *
 * Modeled on raccoon-vtt's server/rooms/budgets.ts at commit 8f2aff5f790f
 * (`TokenBucket`, `SustainedViolation` and the op rate's count of every
 * message), written for Hoard (D-261222-129).
 */

export type Clock = () => number;

export class TokenBucket {
  readonly perSec: number;
  readonly burst: number;
  #tokens: number;
  #last: number;

  constructor(rate: Rate, now: number) {
    this.perSec = rate.perSec;
    this.burst = rate.burst;
    this.#tokens = rate.burst;
    this.#last = now;
  }

  /** Takes `n` tokens at `now` when the bucket holds them. A time before the last one read refills nothing, so the bucket's time never moves back. */
  take(now: number, n = 1): boolean {
    if (now > this.#last) {
      this.#tokens = Math.min(this.burst, this.#tokens + ((now - this.#last) / 1000) * this.perSec);
      this.#last = now;
    }
    if (this.#tokens < n) return false;
    this.#tokens -= n;
    return true;
  }
}

/**
 * Whether a socket has stayed over a threshold for `holdMs`. Each
 * violation extends the streak, and a pause of more than `gapMs` without
 * one ends it, so a socket at twice its rate, whose every other frame
 * still passes, is caught.
 */
export class SustainedViolation {
  readonly holdMs: number;
  readonly gapMs: number;
  #since: number | null = null;
  #last = 0;

  constructor(holdMs: number, gapMs = 1_000) {
    this.holdMs = holdMs;
    this.gapMs = gapMs;
  }

  /** Records a violation at `now`. True once the streak has lasted the whole hold. */
  over(now: number): boolean {
    if (this.#since === null || now - this.#last > this.gapMs) this.#since = now;
    this.#last = Math.max(this.#last, now);
    return now - this.#since >= this.holdMs;
  }
}

export type Verdict = "ok" | "drop" | "abuse";

/**
 * One of a socket's rates: a frame past its bucket is dropped, and a
 * socket that sends more than three times the rate in each second for 10
 * seconds is abuse. The second rule counts every frame, the dropped
 * included, since each costs the server its read.
 */
export class RateGate {
  readonly #bucket: TokenBucket;
  readonly #abuseAt: number;
  readonly #sustained: SustainedViolation;
  #second: number;
  #count = 0;

  constructor(rate: Rate, now: number, opts: { holdMs?: number } = {}) {
    this.#bucket = new TokenBucket(rate, now);
    this.#abuseAt = ABUSE_TIMES * rate.perSec;
    // The count is by whole seconds, so a socket just past three times the
    // rate passes it only near each second's end, about a second apart: the
    // streak's gap allows a second and a half, or it would never be caught.
    this.#sustained = new SustainedViolation(opts.holdMs ?? ABUSE_MS, 1_500);
    this.#second = Math.floor(now / 1000);
  }

  accept(now: number): Verdict {
    const second = Math.floor(now / 1000);
    if (second > this.#second) {
      this.#second = second;
      this.#count = 0;
    }
    this.#count++;
    if (this.#count > this.#abuseAt && this.#sustained.over(now)) return "abuse";
    return this.#bucket.take(now) ? "ok" : "drop";
  }
}

/**
 * The bytes every socket has received since its last whole message, above each socket's floor, across the server
 * (section 7, D-261225-60). Each socket tells it when its own count moves, and a socket that closes takes its count
 * back, so a socket the cap cut frees its bytes at once.
 */
export class ReceivedAcross {
  readonly floor: number;
  readonly cap: number;
  #total = 0;

  constructor(limits: Partial<{ floor: number; cap: number }> = {}) {
    this.floor = limits.floor ?? RECEIVED_ACROSS.floor;
    this.cap = limits.cap ?? RECEIVED_ACROSS.cap;
  }

  /** The bytes above the floors. */
  get total(): number {
    return this.#total;
  }

  /** A socket's count moved from `before` to `after`. */
  moved(before: number, after: number): void {
    this.#total += Math.max(0, after - this.floor) - Math.max(0, before - this.floor);
  }

  /** Whether the sockets hold more than the cap above their floors, and a socket holding `held` holds some of it. */
  past(held: number): boolean {
    return this.#total > this.cap && held > this.floor;
  }
}
