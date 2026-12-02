import type { FastifyBaseLogger, FastifyReply } from "fastify";
import type { z } from "zod";
import type { NamedLimit } from "#shared/accounts.ts";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import type { CampaignLimit } from "#shared/campaigns.ts";
import type { PageLimit } from "#shared/pages.ts";
import type { LimitFamily } from "./budgets.ts";
import type { Verdict } from "./ratelimit.ts";
import type { SessionContext, SessionRequest, SessionStore } from "./sessions.ts";

/**
 * What the account routes share: the typed refusal and the checks every
 * route repeats.
 *
 * Copied from raccoon-vtt's server/auth/http.ts at commit d2768be0258d,
 * with `HttpError`, `enforce`, `parseBody`, `requireSession` and the error
 * handler's part for `HttpError` only. RaccoonVTT gives each route module
 * its own error handler, which hands anything else to the app's. Hoard has
 * one handler for every route (server/app.ts), which calls
 * `sendHttpError()`, so a route registered anywhere answers its refusals
 * the same way, and every other error still answers the bare code that
 * handler gives it.
 */

/** An expected refusal, sent as `{error: code, ...extra}` with its status. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryAfter: number | undefined;
  readonly extra: Record<string, unknown> | undefined;

  constructor(status: number, code: ApiErrorCode, opts: { retryAfter?: number; extra?: Record<string, unknown> } = {}) {
    super(code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryAfter = opts.retryAfter;
    this.extra = opts.extra;
  }
}

/**
 * Throws 429 with Retry-After when a slow limit refuses, after one
 * `rate limited` line naming the limit's family, as the request limiter's
 * refusals do, so the log shows guessing and not only bare 429s.
 */
export function enforce(verdict: Verdict, limit: LimitFamily, log: Pick<FastifyBaseLogger, "info">): void {
  if (verdict === null) return;
  log.info({ limit }, "rate limited");
  throw new HttpError(429, "rate_limited", { retryAfter: verdict });
}

/**
 * The same, naming the budget that refused in the answer too, for the
 * sign-up, Forgot password and Account pages, which say a different thing
 * for each. Only for budgets of the client address or the whole server,
 * read before anything looks at the address typed, for the account's
 * own mail allowance, which only its own session reaches, so the name
 * says nothing about another account, for an email change's new
 * address, whose budget both of the change's outcomes spend alike, for
 * the account's own new campaigns, with the server's number for them in
 * `extra`, so the page can say it, and for the invite and join budgets,
 * each the client address's, the account's own, a campaign's or the
 * server's (docs/design/m2-campaigns.md, section 7), and for the account's
 * own new pages of one audience, with the server's number in `extra`
 * (docs/design/m3-pages.md, section 7).
 */
export function enforceNamed(verdict: Verdict, limit: NamedLimit | CampaignLimit | PageLimit, log: Pick<FastifyBaseLogger, "info">, extra: Record<string, unknown> = {}): void {
  if (verdict === null) return;
  log.info({ limit }, "rate limited");
  throw new HttpError(429, "rate_limited", { retryAfter: verdict, extra: { ...extra, limit } });
}

/** The answer to an HttpError. Its extra fields come from the server's own code, never from the request or a library. */
export function sendHttpError(reply: FastifyReply, err: HttpError): FastifyReply {
  if (err.retryAfter !== undefined) reply.header("retry-after", String(err.retryAfter));
  return reply.code(err.status).send({ error: err.code, ...err.extra });
}

/**
 * The request's live session, as `requireSession()` reads it, when the
 * request names that same session in `header`, else `409
 * session_changed` before anything is read or written. A page's screen
 * names the session it began under, so a request it queued before another
 * sign-in took the device's cookie, in this tab or another, is refused
 * rather than sent as the new account (docs/design/m3-pages.md,
 * D-261202-34).
 */
export async function requireBoundSession(sessions: SessionStore, req: Pick<SessionRequest, "cookies" | "headers">, header: string): Promise<SessionContext> {
  const session = await requireSession(sessions, req);
  if (req.headers[header] !== session.sessionId) throw new HttpError(409, "session_changed");
  return session;
}

/** The request's live session, its expiry slid, or `401 no_session`. */
export async function requireSession(sessions: SessionStore, req: Pick<SessionRequest, "cookies">): Promise<SessionContext> {
  const session = await sessions.session(req);
  if (!session) throw new HttpError(401, "no_session");
  return session;
}

/**
 * The body, checked by its schema, or `400 invalid_body` naming the first
 * field that failed. Only the field's path goes back, never zod's message,
 * which can quote what was sent.
 */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, "invalid_body", { extra: { field: first?.path.join(".") ?? "" } });
  }
  return parsed.data;
}
