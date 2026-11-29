import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { type Dispatcher, fetch } from "undici";
import type { Config } from "../config.ts";
import { HttpError } from "./http.ts";
import { newPasswordProblem, normalizePassword, type PasswordContext, type PasswordRejection } from "./passwords.ts";

/**
 * The optional breached-password check (docs/design/m1-accounts.md,
 * section 6), on when PWNED_PASSWORDS=1: a new password's SHA-1, as the
 * Pwned Passwords range API takes it, is looked up by its first 5 hex
 * characters, so only that prefix leaves the server, and the answer's
 * suffixes are compared here. `Add-Padding: true` asks the API to pad each
 * answer with suffixes it has never seen, counted 0, so the answer's size
 * says nothing about the prefix either.
 *
 * SHA-1 is used only as this API's lookup key, never for storage or
 * integrity (D-261129-19). The hash is of the NFC form, the form every
 * password is counted, hashed and verified in (server/auth/passwords.ts).
 *
 * The call goes through the strict egress port, which allows
 * api.pwnedpasswords.com when the check is on (docker/egress-entrypoint.sh),
 * for 5 seconds. The check is an extra on top of the length, list and
 * context rules, so when the API does not answer the password is taken and
 * one `breach check unavailable` line is logged: failing closed would stop
 * every sign-up, reset and password change while the API is down.
 */
const RANGE = "https://api.pwnedpasswords.com/range/";
/** How long the range API may take before the check counts as unavailable. */
export const RANGE_MS = 5_000;
/**
 * The most an answer may hold. A padded range has 800 to 1,000 lines of
 * about 40 bytes, so anything near this is no range answer at all.
 */
const ANSWER_MAX = 256 * 1024;

export type BreachResult = "breached" | "clear" | "unavailable";

export function breachCheckEnabled(config: Pick<Config, "PWNED_PASSWORDS">): boolean {
  return config.PWNED_PASSWORDS === "1";
}

/** The SHA-1 the API keys passwords by, in uppercase hex, as its answers spell suffixes. */
function lookupKey(password: string): string {
  return createHash("sha1").update(normalizePassword(password), "utf8").digest("hex").toUpperCase();
}

export async function breachedPassword(dispatcher: Dispatcher, password: string, timeoutMs: number = RANGE_MS): Promise<BreachResult> {
  const key = lookupKey(password);
  const prefix = key.slice(0, 5);
  const suffix = key.slice(5);
  try {
    const res = await fetch(RANGE + prefix, { headers: { "add-padding": "true" }, dispatcher, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) return "unavailable";
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > ANSWER_MAX) return "unavailable";
    }
    return rangeVerdict(text, suffix);
  } catch {
    return "unavailable";
  }
}

/** One line of a range answer: the hash's other 35 hex characters, a colon and how many times it was seen. A padding line counts 0. */
const RANGE_ROW = /^([0-9A-F]{35}):(\d+)$/i;

/**
 * What a range answer says of `suffix`. Only well-formed rows count: an
 * empty answer, or one with any other line, such as an error page sent
 * with a 200, is unavailable, never clear, so the warning is logged.
 */
function rangeVerdict(text: string, suffix: string): BreachResult {
  let rows = 0;
  let breached = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const row = RANGE_ROW.exec(trimmed);
    if (!row) return "unavailable";
    rows++;
    if (row[1]!.toUpperCase() === suffix && Number(row[2]) > 0) breached = true;
  }
  if (rows === 0) return "unavailable";
  return breached ? "breached" : "clear";
}

/**
 * Why a new password is refused, or null: the rules of
 * server/auth/passwords.ts first, so a password they refuse is never looked
 * up, then the breach lookup when the check is on.
 */
export async function newPasswordRefusal(
  deps: { config: Pick<Config, "PWNED_PASSWORDS">; strict: Dispatcher },
  password: string,
  context: PasswordContext,
  log: Pick<FastifyBaseLogger, "warn">,
): Promise<PasswordRejection | null> {
  const problem = newPasswordProblem(password, context);
  if (problem !== null || !breachCheckEnabled(deps.config)) return problem;
  const result = await breachedPassword(deps.strict, password);
  if (result === "unavailable") log.warn("breach check unavailable");
  return result === "breached" ? "breached" : null;
}

/**
 * The same, as the `400 password_rejected` answer with its reason. Every
 * route that sets a password calls it with the account's address and
 * display name, before the hash.
 */
export async function requireNewPassword(
  deps: { config: Pick<Config, "PWNED_PASSWORDS">; strict: Dispatcher },
  password: string,
  context: PasswordContext,
  log: Pick<FastifyBaseLogger, "warn">,
): Promise<void> {
  const reason = await newPasswordRefusal(deps, password, context, log);
  if (reason !== null) throw new HttpError(400, "password_rejected", { extra: { reason } });
}
