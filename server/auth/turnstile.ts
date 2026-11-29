import type { FastifyBaseLogger, FastifyRequest } from "fastify";
import { type Dispatcher, fetch } from "undici";
import type { Config } from "../config.ts";
import { clientIp } from "./clientIp.ts";
import { HttpError } from "./http.ts";

/**
 * Cloudflare Turnstile on open sign-up without an invite, and on each
 * sign-in to a typed address with 10 or more failures in the last hour,
 * when TURNSTILE_SECRET is set (docs/design/m1-accounts.md, sections 4.2,
 * 4.3 and 6).
 *
 * The verification call goes through the strict egress port, which allows
 * challenges.cloudflare.com when Turnstile is configured
 * (docker/egress-entrypoint.sh). The dispatcher is always explicit, never
 * the environment's proxy variables, so this call cannot silently go
 * direct in production. It is the app's one strict dispatcher
 * (server/egress.ts), which `buildApp()` makes and hands every caller, so
 * a CONNECT squid takes and never answers fails at that dispatcher's
 * limit, and development without squid connects directly through its
 * guarded lookup.
 *
 * Copied from raccoon-vtt's server/auth/turnstile.ts at commit
 * d2768be0258d. The dispatcher is a parameter rather than one this module
 * builds and caches, so tests pass a stand-in for Cloudflare as they pass
 * the app its hasher, `requireSolvedCheck()` is Hoard's: the refusals
 * RaccoonVTT's routes each write out, and `remoteip` goes only when the
 * visitor's address is known (`turnstileRemoteIp()`).
 */
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TOKEN_MAX = 2048;
/** How long siteverify may take before the check counts as unavailable. */
export const SITEVERIFY_MS = 10_000;

export type TurnstileResult = "ok" | "failed" | "unavailable";

export function turnstileEnabled(config: Pick<Config, "TURNSTILE_SECRET">): boolean {
  return Boolean(config.TURNSTILE_SECRET);
}

/**
 * The visitor's own address for siteverify's `remoteip`, never the /64
 * that the limits count by: Cloudflare compares it with the address that
 * solved the challenge. Only when TRUST_CF_CONNECTING_IP=1. Without it the
 * socket address is the tunnel's or proxy's in front, often a private one,
 * which Cloudflare would compare with the visitor's, so none is sent.
 */
export function turnstileRemoteIp(req: FastifyRequest, config: Pick<Config, "TRUST_CF_CONNECTING_IP">): string | null {
  return config.TRUST_CF_CONNECTING_IP === "1" ? clientIp(req, true) : null;
}

/** `ip` is `turnstileRemoteIp()`'s, and null sends no `remoteip`. */
export async function verifyTurnstile(
  config: Pick<Config, "TURNSTILE_SECRET" | "production" | "publicOrigin">,
  dispatcher: Dispatcher,
  token: string | undefined,
  ip: string | null,
  timeoutMs: number = SITEVERIFY_MS,
): Promise<TurnstileResult> {
  const secret = config.TURNSTILE_SECRET;
  if (!secret) return "ok";
  if (!token || token.length > TOKEN_MAX) return "failed";
  try {
    const res = await fetch(SITEVERIFY, {
      method: "POST",
      body: new URLSearchParams({ secret, response: token, ...(ip !== null ? { remoteip: ip } : {}) }),
      dispatcher,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return "unavailable";
    const data = (await res.json()) as { success?: unknown; hostname?: unknown };
    if (data.success !== true) return "failed";
    // Cloudflare's advice: a token solved on another site that shares this
    // widget must not count here. Only in production, because Cloudflare's
    // test keys always report a placeholder hostname.
    if (config.production && data.hostname !== new URL(config.publicOrigin).hostname) return "failed";
    return "ok";
  } catch {
    // Fail closed: nothing Turnstile guards goes ahead (an open sign-up, a
    // challenged sign-in) while Cloudflare cannot vouch for it.
    return "unavailable";
  }
}

/**
 * A solved check, or the route's refusal: `403 turnstile_required` with
 * no token, `403 turnstile_failed` when Cloudflare refused it and `503
 * turnstile_unavailable` when Cloudflare did not answer, which writes one
 * `turnstile unavailable` line with nothing else (Appendix I). The token
 * itself never reaches a log line.
 */
export async function requireSolvedCheck(
  config: Pick<Config, "TURNSTILE_SECRET" | "production" | "publicOrigin">,
  dispatcher: Dispatcher,
  token: string | undefined,
  ip: string | null,
  log: Pick<FastifyBaseLogger, "warn">,
): Promise<void> {
  if (!turnstileEnabled(config)) return;
  if (!token) throw new HttpError(403, "turnstile_required");
  const result = await verifyTurnstile(config, dispatcher, token, ip);
  if (result === "failed") throw new HttpError(403, "turnstile_failed");
  if (result === "unavailable") {
    log.warn("turnstile unavailable");
    throw new HttpError(503, "turnstile_unavailable");
  }
}
