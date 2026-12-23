import type { FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import { clientIp } from "./clientIp.ts";
import { ipKey } from "./ipKey.ts";
import type { SlowLimits, Verdict } from "./ratelimit.ts";
import type { Queryable } from "./tx.ts";

/**
 * The slow limits of sign-in, sign-up and the sensitive changes
 * (docs/design/m1-accounts.md, section 6): each key's name and each
 * budget's window and size, in one place, so a route cannot count under a
 * key another route spells differently.
 */

/** A budget: at most `limit` rows of a key in a sliding window of `seconds`. */
export type Budget = { seconds: number; limit: number };

const HOUR = 3_600;

/** Every sign-in attempt from one client address, whatever its cookie or result. */
export const SIGNIN_TRY: Budget = { seconds: HOUR, limit: 100 };
/** Successful sign-ins from one client address, as RaccoonVTT limits successful joins. */
export const SIGNIN_OK: Budget = { seconds: HOUR, limit: 30 };
/**
 * Failed sign-ins to one typed address in a sliding hour, from every client
 * address, at which each sign-in to it needs a solved Turnstile check
 * (D-261129-20). Never a refusal.
 */
export const SIGNIN_CHALLENGE: Budget = { seconds: HOUR, limit: 10 };
/** Accounts made from sign-up invites from one client address. */
export const REDEEM_IP: Budget = { seconds: HOUR, limit: 30 };
/** Current-password checks for one account, whatever their result. */
export const REAUTH_TRY: Budget = { seconds: HOUR, limit: 30 };
/** Anonymous requests that may queue an email, sign-up and Forgot password, from one client address. */
export const MAIL_IP: Budget = { seconds: HOUR, limit: 20 };

/** Trips to the sign-in provider begun, and ended, from one client address (docs/design/sso.md, section 8). */
export const SSO_START: Budget = { seconds: HOUR, limit: 60 };
export const SSO_FINISH: Budget = { seconds: HOUR, limit: 60 };
/**
 * Finishes from one client address at once. Each asks the provider, through
 * the few requests everybody shares (server/sso/providerWay.ts), so an
 * hour's 60 sent together with made-up codes would keep the next person
 * waiting past their own limit.
 */
export const SSO_FINISH_BURST: Budget = { seconds: 10, limit: 10 };

const DAY = 24 * HOUR;

/** Accounts open sign-up makes from one client address, and across the server, each a day (SIGNUPS_PER_IP_PER_DAY and SIGNUPS_PER_DAY). */
export function signupBudgets(config: Pick<Config, "SIGNUPS_PER_IP_PER_DAY" | "SIGNUPS_PER_DAY">): { ip: Budget; site: Budget } {
  return { ip: { seconds: DAY, limit: config.SIGNUPS_PER_IP_PER_DAY }, site: { seconds: DAY, limit: config.SIGNUPS_PER_DAY } };
}

/**
 * The limit keys. Failure keys (`signinIp`, `signinAddr`, `reauth`) only
 * record and are read through `SlowLimits.growingDelay()`, and the rest
 * are budgets taken with `SlowLimits.reserve()`.
 */
export const limitKey = {
  signinTry: (ip: string) => `signin:try:ip:${ip}`,
  signinOk: (ip: string) => `signin:ok:ip:${ip}`,
  /** Failed sign-ins, wrong current passwords and `email_taken` answers, from one client address. */
  signinIp: (ip: string) => `signin:ip:${ip}`,
  /** Failed sign-ins to one typed address, from every client address, by the address's HMAC (server/auth/addressKey.ts). */
  signinAddr: (addressHmac: string) => `signin:addr:${addressHmac}`,
  redeemIp: (ip: string) => `redeem:ip:${ip}`,
  reauthTry: (accountId: string) => `reauth:try:${accountId}`,
  /** Wrong current passwords for one account. */
  reauth: (accountId: string) => `reauth:${accountId}`,
  mailIp: (ip: string) => `mail:ip:${ip}`,
  /** Accounts made by open sign-up, from one client address and across the server. */
  signupIp: (ip: string) => `signup:ip:${ip}`,
  signupSite: () => "signup:site",
  ssoStart: (ip: string) => `sso:start:ip:${ip}`,
  ssoFinish: (ip: string) => `sso:finish:ip:${ip}`,
  ssoFinishBurst: (ip: string) => `sso:finish:burst:ip:${ip}`,
} as const;

/**
 * A key's family, as the `rate limited` line names it (Appendix I): the
 * key without its address, account or HMAC, which never reach the log.
 */
export type LimitFamily = "signin:try" | "signin:ok" | "signin:ip" | "redeem:ip" | "reauth:try" | "reauth" | "signup:ip" | "signup:site" | "mail:ip" | "mail:account" | "mail:invite" | "sso:start" | "sso:finish" | "sso:finish:burst";

/** The client address as the slow limits count it: `clientIp()`, then an IPv6 /64 as one. */
export function limitIp(req: FastifyRequest, config: Pick<Config, "TRUST_CF_CONNECTING_IP">): string {
  return ipKey(clientIp(req, config.TRUST_CF_CONNECTING_IP === "1"));
}

/**
 * Whether a budget is spent, read without taking a slot: the seconds until
 * its oldest row leaves the window, or null. A route reads it before work
 * the budget would refuse anyway, such as a hash, and reserves the slot
 * later in the transaction that acts.
 */
export async function budgetSpent(limits: SlowLimits, key: string, budget: Budget, q?: Queryable): Promise<Verdict> {
  const state = await limits.window(key, budget.seconds, q);
  return state.n >= budget.limit ? Math.max(1, Math.ceil(state.oldestExpiresIn)) : null;
}
