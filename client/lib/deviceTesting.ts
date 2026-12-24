import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import type { KeyValue, StorageLock } from "./deviceStore.ts";

/*
 * A device for the tests of section 5.6's copies (docs/design/m3-pages.md):
 * one storage that several model tabs share, which can refuse writes as a
 * full device does, and the `hoard.storage` lock as a queue, which a test
 * can replace with none to show what the lock is for.
 */

/** `localStorage` in memory. `full` makes every `setItem()` throw, as a device out of room does. `between` runs before each read and write, where another tab could act. */
export class MemoryStorage implements KeyValue {
  readonly items = new Map<string, string>();
  full = false;
  between: (() => void) | null = null;

  get length(): number {
    return this.items.size;
  }

  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    this.between?.();
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.between?.();
    if (this.full) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.between?.();
    this.items.delete(key);
  }
}

/**
 * `hoard.storage` as a queue: one run at a time, in the order asked. With
 * `sync`, a run that finds the lock free runs at once, so a model test
 * stays synchronous, as one tab at a time is.
 */
export class QueueLock {
  #held = false;
  readonly #waiting: Array<() => void> = [];
  /** Whether each run waits for a later turn of the event loop, as a browser's lock request does. */
  readonly #later: boolean;

  constructor(opts: { later?: boolean } = {}) {
    this.#later = opts.later ?? false;
  }

  /** Whether a run holds the lock now. */
  held(): boolean {
    return this.#held;
  }

  readonly lock: StorageLock = <T>(run: () => T): Promise<T> => {
    if (!this.#later) return this.#now(run);
    return new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.#now(run));
  };

  /** Runs `run` when the lock is free, at once if it is free now. */
  #now<T>(run: () => T): Promise<T> {
    if (!this.#held) return Promise.resolve(this.#run(run));
    return new Promise<T>((resolve, reject) => {
      this.#waiting.push(() => {
        try {
          resolve(this.#run(run));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  #run<T>(run: () => T): T {
    this.#held = true;
    try {
      return run();
    } finally {
      this.#held = false;
      this.#waiting.shift()?.();
    }
  }
}

let marks = 0;
/** A new mark, distinct within a test run. */
export function testMark(): string {
  return `mark-${++marks}`;
}

const { seed, runs } = runSettings(process.env);

/** `holds()` for an async property: the same seed and FC_RUNS, awaited. */
export async function holdsAsync<Ts>(property: fc.IAsyncProperty<Ts>, numRuns: number): Promise<void> {
  await fc.assert(property, { seed, numRuns: runs ?? numRuns });
}

/** `held` without which edits its values are, for a test that asks only what they say. */
export function untyped<T extends { typed?: unknown }>(held: T | null): Omit<T, "typed"> | null {
  if (held === null) return null;
  const { typed: _typed, ...said } = held;
  return said;
}

/** Timers on a model clock, fired by the test as time passes. */
export class ModelClock {
  now = 0;
  readonly #timers: Array<{ at: number; run: () => void; owner: object }> = [];

  /** `PageCopy`'s schedule for `owner`, whose timers a frozen tab holds back. */
  schedule(owner: object): (run: () => void, ms: number) => () => void {
    return (run, ms) => {
      const timer = { at: this.now + ms, run, owner };
      this.#timers.push(timer);
      return () => {
        const at = this.#timers.indexOf(timer);
        if (at >= 0) this.#timers.splice(at, 1);
      };
    };
  }

  /** Fires every timer due by now, but those of owners held back. */
  fire(held: (owner: object) => boolean = () => false): void {
    for (;;) {
      const due = this.#timers.find((t) => t.at <= this.now && !held(t.owner));
      if (due === undefined) return;
      this.#timers.splice(this.#timers.indexOf(due), 1);
      due.run();
    }
  }
}

/** Lets everything that can settle now settle, promises and later turns of the event loop, as the browser does between events. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
