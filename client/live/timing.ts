import { BACKOFF } from "#shared/live/limits.ts";

/**
 * Time for the live connection, given to it so the tests drive it with a
 * fake clock instead of waiting on real timers.
 *
 * Modeled on raccoon-vtt's client/state/timing.ts at commit 8f2aff5f790f,
 * written for Hoard (D-261222-129).
 */
export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

/**
 * The wait before reconnect attempt `attempt` (docs/design/m5-coediting.md,
 * section 5.1): 250 ms doubling to the cap, 5 seconds or a minute after
 * `4011`, then spread by up to 30 percent either way, so phones that lost
 * the same Wi-Fi do not all come back in the same moment.
 */
export function backoffDelay(attempt: number, random: () => number, capMs: number = BACKOFF.capMs): number {
  const base = Math.min(capMs, BACKOFF.baseMs * 2 ** Math.max(0, Math.min(attempt, 30)));
  const spread = 1 + (random() * 2 - 1) * BACKOFF.jitter;
  return Math.round(base * spread);
}

/** A timer slot that keeps one pending callback and forgets it once it fires. */
export class Timer {
  #handle: unknown = null;
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  get pending(): boolean {
    return this.#handle !== null;
  }

  set(ms: number, fn: () => void): void {
    this.clear();
    this.#handle = this.#clock.setTimeout(
      () => {
        this.#handle = null;
        fn();
      },
      Math.max(0, ms),
    );
  }

  clear(): void {
    if (this.#handle !== null) this.#clock.clearTimeout(this.#handle);
    this.#handle = null;
  }
}
