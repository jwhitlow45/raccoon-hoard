import { ABUSE_MS, ABUSE_TIMES, EDIT_BYTES_RATE, EDIT_RATE, RECEIVED_ACROSS, type Rate } from "#shared/live/limits.ts";

/**
 * The counters behind the socket's rates and bounds (docs/design/m5-coediting.md,
 * section 7): token buckets, the tracker that turns a socket sending
 * three times a rate for 10 seconds into a `4008` close, the edit rates,
 * each account's allowance of the thread's time, and the bytes received
 * between whole messages, by socket and across the server. Each takes a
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

  /** The milliseconds from `now` until the bucket holds `n` tokens, 0 where it does. */
  until(now: number, n: number): number {
    return Math.max(0, ((n - this.#at(now)) / this.perSec) * 1000);
  }

  /** Whether the bucket holds its whole burst at `now`, as a new one does. */
  full(now: number): boolean {
    return this.#at(now) >= this.burst;
  }

  #at(now: number): number {
    return now > this.#last ? Math.min(this.burst, this.#tokens + ((now - this.#last) / 1000) * this.perSec) : this.#tokens;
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

  /** Whether a streak still runs at `now`, one more violation extending it. */
  running(now: number): boolean {
    return this.#since !== null && now - this.#last <= this.gapMs;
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

  /** Counts `n` at `now`, one frame or an edit's bytes. */
  accept(now: number, n = 1): Verdict {
    return this.count(now, n) === "abuse" ? "abuse" : this.take(now, n);
  }

  /** Counts `n` at `now` toward abuse alone, as each piece of a joined edit's bytes as it comes. */
  count(now: number, n = 1): "ok" | "abuse" {
    const second = Math.floor(now / 1000);
    if (second > this.#second) {
      this.#second = second;
      this.#count = 0;
    }
    this.#count += n;
    return this.#count > this.#abuseAt && this.#sustained.over(now) ? "abuse" : "ok";
  }

  /** Takes `n` at `now` from the bucket alone, as a joined edit's bytes, whose pieces counted toward abuse. */
  take(now: number, n = 1): "ok" | "drop" {
    return this.#bucket.take(now, n) ? "ok" : "drop";
  }

  /** The milliseconds from `now` until the bucket holds `n`. */
  until(now: number, n: number): number {
    return this.#bucket.until(now, n);
  }

  /**
   * Whether the gate is as a new one at `now`: its bucket full, nothing counted in the second under way and no streak
   * running, so dropping it forgets nothing. A piece's bytes count and take no token, so a full bucket alone would drop
   * what pieces counted this second (SOCKET-ASTRA-04, FABLE-17).
   */
  idle(now: number): boolean {
    const counting = Math.floor(now / 1000) <= this.#second && this.#count > 0;
    return this.#bucket.full(now) && !counting && !this.#sustained.running(now);
  }
}

/**
 * The edit rates of one socket or one account: each edit counts once and its bytes as they are, and an edit past either
 * rate is dropped, which the edit answers `busy`, while three times either for 10 seconds is abuse (section 7). The
 * bytes and the count are read apart, so the wiring can count each where it reads the edit.
 */
export class EditGate {
  readonly #edits: RateGate;
  readonly #bytes: RateGate;

  constructor(now: number) {
    this.#edits = new RateGate(EDIT_RATE, now);
    this.#bytes = new RateGate(EDIT_BYTES_RATE, now);
  }

  /** Counts an edit's bytes. */
  bytes(now: number, bytes: number): Verdict {
    return this.#bytes.accept(now, bytes);
  }

  /** Counts a piece's bytes toward abuse as it comes, which its joined edit's bytes then do not again. */
  pieceBytes(now: number, bytes: number): "ok" | "abuse" {
    return this.#bytes.count(now, bytes);
  }

  /** Takes a joined edit's bytes from the byte rate's bucket, its pieces having counted toward abuse. */
  joinedBytes(now: number, bytes: number): "ok" | "drop" {
    return this.#bytes.take(now, bytes);
  }

  /** Whether both rates are as new ones at `now`, so an account's gate may go and come back new, owing nothing. */
  idle(now: number): boolean {
    return this.#edits.idle(now) && this.#bytes.idle(now);
  }

  /** The milliseconds from `now` until the byte rate holds an edit of `bytes`, which is never past its burst. */
  bytesUntil(now: number, bytes: number): number {
    return this.#bytes.until(now, bytes);
  }

  /** Counts an edit. */
  edit(now: number): Verdict {
    return this.#edits.accept(now);
  }
}

/** Each account's allowance of the thread's CPU time: 10 seconds at most, filling by 0.2 seconds a second. */
export const ALLOWANCE = { ms: 10_000, perSecondMs: 200 } as const;

/**
 * Each account's allowance of the thread's CPU time for its edits, across the server (section 7). Each edit takes what
 * its synchronous stretches took, the room's state, the update, `collect()`, the corrections, the guard and the room's
 * own apply added up, never a difference across an `await`, accepted or refused, so an account takes about a fifth of
 * the thread for good and 10 seconds at once. An edit from an account below zero is refused `busy` before its
 * preflight, with the seconds until the allowance is at zero again, and that `busy` counts toward neither `4011` nor
 * the closing for abuse. Each edit is charged as its work ends and the next one reads the balance after, so an account
 * overdraws by one edit for each campaign it has one under way in.
 */
export class Allowances {
  readonly limits: { ms: number; perSecondMs: number };
  readonly #now: Clock;
  /** The accounts that spent some of theirs, with what they had left and when. An account at its whole allowance has none. */
  readonly #spent = new Map<string, { left: number; at: number }>();

  constructor(now: Clock, limits: Partial<{ ms: number; perSecondMs: number }> = {}) {
    this.#now = now;
    this.limits = { ...ALLOWANCE, ...limits };
  }

  /** The account's allowance now, in milliseconds, below zero once it overdrew. */
  left(account: string): number {
    const spent = this.#spent.get(account);
    if (spent === undefined) return this.limits.ms;
    const left = spent.left + (Math.max(0, this.#now() - spent.at) / 1000) * this.limits.perSecondMs;
    if (left < this.limits.ms) return left;
    this.#spent.delete(account);
    return this.limits.ms;
  }

  /**
   * Takes `ms` of the account's allowance, below zero where it overdraws. An account that spends for the first time
   * since it was whole sweeps every account whole again, so an account that never edits again keeps nothing here
   * (OPUS-8, FABLE-11).
   */
  charge(account: string, ms: number): void {
    const left = this.left(account) - ms;
    if (left >= this.limits.ms) {
      this.#spent.delete(account);
      return;
    }
    if (!this.#spent.has(account)) for (const other of [...this.#spent.keys()]) this.left(other);
    this.#spent.set(account, { left, at: this.#now() });
  }

  /** How many accounts hold some of their allowance spent. */
  get spending(): number {
    return this.#spent.size;
  }

  /** The whole seconds until the account's allowance is at zero again, 0 while it is not below zero. */
  retry(account: string): number {
    const left = this.left(account);
    return left >= 0 ? 0 : Math.ceil(-left / this.limits.perSecondMs);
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

/**
 * One socket's bytes received since its last whole message, which its own bound judges, and the bytes it keeps alive,
 * which the server's cap judges and `ReceivedAcross` counts (section 7, D-261223-103, D-261225-60). An unfinished
 * frame's first bytes keep the whole network read they came in, the whole messages before them in it included, so
 * `held` counts that read until the next whole message. A closing socket counts nothing.
 */
export class ReceivedBytes {
  readonly #across: ReceivedAcross;
  readonly #max: number;
  readonly #closing: () => boolean;
  #count = 0;
  #held = 0;
  #lastRead = 0;

  constructor(across: ReceivedAcross, max: number, closing: () => boolean) {
    this.#across = across;
    this.#max = max;
    this.#closing = closing;
  }

  /** The bytes since the last whole message. */
  get count(): number {
    return this.#count;
  }

  /** The bytes the socket keeps alive, `count` among them. */
  get held(): number {
    return this.#held;
  }

  /** A network read of `bytes`, counted as it arrives, before ws reads it. */
  read(bytes: number): void {
    this.#lastRead = bytes;
    this.#set(this.#count + bytes, this.#held + bytes);
  }

  /** A whole message, with `ahead` bytes ws holds behind it, which count toward the next one and keep their read alive. */
  message(ahead: number): void {
    this.#set(ahead, ahead > 0 ? Math.max(ahead, this.#lastRead) : 0);
  }

  /** A pong of `bytes` that answered the server's own ping, which comes off the count. */
  pong(bytes: number): void {
    const count = Math.max(0, this.#count - bytes);
    this.#set(count, this.#held - (this.#count - count));
  }

  /** The socket was cut or closed: its bytes go back at once, before the next read of another socket is judged. */
  end(): void {
    this.#set(0, 0);
  }

  /** The bound the socket is past: its own, or the server's cap while it keeps some of the bytes above the floors. */
  past(): "socket" | "server" | null {
    if (this.#count > this.#max) return "socket";
    return this.#across.past(this.#held) ? "server" : null;
  }

  #set(count: number, held: number): void {
    const before = this.#held;
    const closing = this.#closing();
    this.#count = closing ? 0 : count;
    this.#held = closing ? 0 : held;
    this.#across.moved(before, this.#held);
  }
}
