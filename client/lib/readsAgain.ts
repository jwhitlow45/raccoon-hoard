import { ApiError } from "./api.ts";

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
