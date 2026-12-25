import { ApiError } from "./api.ts";
import { onConnection } from "./connection.ts";

/** How long a screen waits before each time it reads again by itself, in seconds, the last one from then on. */
const WAITS = [5, 15, 45, 60] as const;

/** What a proxy in front of the server answers while the server is away or starting, and the server while it is busy. */
const AWAY = [502, 503, 504];

/** Whether a read failed for something that passes: no answer came, or none from the server behind its proxy, or a busy server's. Any other answer would be the same again. */
export function passes(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.code === "network" || AWAY.includes(error.status));
}

/** How long to wait, in ms, after `tries` reads by itself, and never less than the server asked for. */
export function waitBefore(tries: number, { retryAfter }: ApiError): number {
  return Math.max(WAITS[Math.min(tries, WAITS.length - 1)]!, retryAfter ?? 0) * 1000;
}

/**
 * Reads again by itself after `error`, only while the tab is seen: once its
 * wait is over, which counts as one of `tries`, and as soon as the browser is
 * back online or the tab is shown again. Where the server named a time, those
 * two wait for it as well (WORDS-07). Returns the way to stop.
 */
export function readsAgain(error: ApiError, tries: { current: number }, read: () => void): () => void {
  const failedAt = performance.now();
  const seen = () => {
    if (document.visibilityState === "visible") read();
  };
  let timer = setTimeout(() => {
    tries.current++;
    seen();
  }, waitBefore(tries.current, error));
  const back = () => {
    if (document.visibilityState !== "visible" || !navigator.onLine) return;
    const left = failedAt + (error.retryAfter ?? 0) * 1000 - performance.now();
    if (left <= 0) return read();
    clearTimeout(timer);
    timer = setTimeout(seen, left);
  };
  const stop = onConnection(back);
  document.addEventListener("visibilitychange", back);
  return () => {
    clearTimeout(timer);
    stop();
    document.removeEventListener("visibilitychange", back);
  };
}

/**
 * Calls `read` each time the tab is shown again, for a screen that somebody
 * who comes back expects to be current. Returns the way to stop. While what
 * it shows is a `failure()` that passes, **Try again** under it reads by
 * itself (`readsAgain()`), so this doesn't: one return to the tab makes one
 * read, and none before the time the server named (WORDS-07).
 */
export function onShown(read: () => void, failure: () => unknown): () => void {
  const shown = () => {
    if (document.visibilityState === "visible" && !passes(failure())) read();
  };
  document.addEventListener("visibilitychange", shown);
  return () => document.removeEventListener("visibilitychange", shown);
}
