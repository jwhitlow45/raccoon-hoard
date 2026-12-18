import { ApiError } from "./api.ts";

/*
 * How an image on its way asks a busy server again (docs/design/m4b-images.md,
 * Appendix C): after a `503 busy`, as an account's one intake slot or the
 * decoder answers, it asks again after the answer's Retry-After, or 2
 * seconds when it names none, never sooner than a second, for a minute from
 * the first busy answer, and then takes the busy refusal and its words. The
 * editor's image adds (client/lib/imageAdds.ts) and the cover sheet's
 * upload and fetch (client/components/PageCover.tsx) share it (D-261218-13).
 */

/** A busy server is asked again for this long after its first busy answer, then the image is refused with words (Appendix C). */
export const BUSY_RETRY_MS = 60_000;
/** The wait before asking a busy server again, when its answer names none. */
const BUSY_WAIT_MS = 2_000;

/** One image's busy answers: when the first came, and so how long to wait after each. */
export class BusyRetry {
  #since: number | null = null;

  /**
   * How long to wait before asking again after `err`, or null to stop: an
   * answer that is not busy, or a busy one a minute or more after the
   * first. A Retry-After past the minute, as a proxy may send, is held to
   * what is left of it, so the image is refused on time.
   */
  wait(err: unknown, now: number): number | null {
    if (!(err instanceof ApiError && err.code === "busy")) return null;
    this.#since ??= now;
    const left = BUSY_RETRY_MS - (now - this.#since);
    if (left <= 0) return null;
    const asked = err.retryAfter !== null ? err.retryAfter * 1_000 : BUSY_WAIT_MS;
    return Math.max(1_000, Math.min(asked, left));
  }
}

/** The clock retryBusy() waits on, which a test replaces. */
export type BusyClock = { now(): number; sleep(ms: number, signal: AbortSignal): Promise<void> };

const realClock: BusyClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const stop = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      }, ms);
      signal.addEventListener("abort", stop, { once: true });
    }),
};

/**
 * Calls `send()` until it answers, asking a busy server again as BusyRetry
 * says, and throws the refusal that ends it. An abort ends a wait at once,
 * and nothing is sent after it.
 */
export async function retryBusy<T>(send: () => Promise<T>, signal: AbortSignal, clock: BusyClock = realClock): Promise<T> {
  const busy = new BusyRetry();
  for (;;) {
    try {
      return await send();
    } catch (err) {
      const wait = signal.aborted ? null : busy.wait(err, clock.now());
      if (wait === null) throw err;
      await clock.sleep(wait, signal);
    }
  }
}
