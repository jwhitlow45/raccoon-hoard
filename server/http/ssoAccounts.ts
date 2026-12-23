import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Account, SsoAnswerBody, SsoAnswered } from "#shared/accounts.ts";
import { createAccount, readAccount } from "../accounts/account.ts";
import { lockSignupAddress } from "../accounts/emailLinks.ts";
import { liveInviteByToken, spendInviteUse } from "../accounts/invites.ts";
import { effectiveSignupMode, storedSignupMode } from "../accounts/signupMode.ts";
import { budgetSpent, limitIp, limitKey, REDEEM_IP, SIGNIN_OK, signupBudgets } from "../auth/budgets.ts";
import { enforce, enforceNamed, HttpError } from "../auth/http.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import { redeemInvite, type InviteSecret } from "../campaigns/invites.ts";
import { setScope } from "../campaigns/scope.ts";
import { linkedAccount, linkIdentity, type Identity } from "../sso/identities.ts";
import { keepMade, useQuestion, type Named } from "../sso/trips.ts";
import type { AuthDeps } from "./deps.ts";
import { campaignInviteChecks } from "./invites.ts";
import { campaignInviteOf, joinBudgetsLeft, logJoinedSignUp, requireNotClosed, reserveJoinBudgets } from "./signUp.ts";

/** Thrown inside a transaction that finds the identity's link gone, or made, so it rolls back all it did. */
class LinkChanged extends Error {}

type NewAccount = Extract<z.output<typeof SsoAnswerBody>, { answer: "new" }>;
/** What lets a new person in: an invite, already checked, or nothing where the server lets anyone make an account. */
type From = { kind: "signup"; inviteId: string } | { kind: "campaign"; secret: InviteSecret; campaignId: string } | { kind: "anyone" };

/**
 * Signing in as an identity at the provider, and making its account
 * (docs/design/sso.md, section 3.1). Whoever may make an account without
 * the provider may make one with it (D-261223-504), so the invites, the
 * mode, the budgets and the locks are sign-up's own (server/http/signUp.ts),
 * in its order.
 */
export function ssoAccounts(deps: AuthDeps) {
  const { pool, config, sessions, limits } = deps;
  const signups = signupBudgets(config);
  const campaignInvites = campaignInviteChecks(deps);

  /**
   * A session as after a password, or null when no account has this
   * identity. The link is read again once the account is locked, so an
   * unlink that committed meanwhile wins. The sign-in uses up the trip with
   * this token, or the question it ended on, or answers `400 sso_expired`
   * when another answer did or a sign-out ended it.
   */
  async function signIn(req: FastifyRequest, reply: FastifyReply, token: string, who: Identity): Promise<Account | null> {
    const id = await linkedAccount(pool, who);
    if (id === null) return null;
    const ip = limitIp(req, config);
    try {
      const { session, account } = await withTx(pool, async (tx) => {
        enforce(await limits.reserve(tx, limitKey.signinOk(ip), SIGNIN_OK.seconds, SIGNIN_OK.limit), "signin:ok", req.log);
        const session = await sessions.startSession(tx, req, id);
        const account = await readAccount(tx, id, deps.email);
        if (!session || !account || (await linkedAccount(tx, who)) !== id) throw new LinkChanged();
        if (!(await keepMade(tx, token, session.id))) throw new HttpError(400, "sso_expired");
        return { session, account };
      });
      sessions.setCookie(reply, session.token);
      req.log.info({ accountId: id, sessionId: session.id, method: "sso" }, "signed in");
      return account;
    } catch (err) {
      if (err instanceof LinkChanged) return null;
      throw err;
    }
  }

  /** `403 signup_closed` unless a person with no invite may make an account with the provider now. */
  async function requireAnyone(q: Queryable): Promise<void> {
    if (config.sso?.autoCreate !== true || effectiveSignupMode(await storedSignupMode(q), deps.email) === "closed") throw new HttpError(403, "signup_closed");
  }

  /**
   * The invite the answer carries, checked and not spent, and its budgets,
   * read and not taken, so a request they would refuse writes nothing. No
   * Turnstile check without an invite, since the person has just signed in
   * at the provider. A campaign code keeps its own.
   */
  async function lookUp(req: FastifyRequest, body: NewAccount): Promise<From> {
    const ip = limitIp(req, config);
    const secret = campaignInviteOf(body);
    if (secret !== null) {
      await requireNotClosed(pool, deps.email);
      const found = await campaignInvites.preview(req, secret, body.turnstileToken, { accountId: null, campaignId: body.campaignId ?? "" });
      enforceNamed(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
      await joinBudgetsLeft(limits, ip, found.campaign.id, req.log);
      return { kind: "campaign", secret, campaignId: found.campaign.id };
    }
    if (body.invite !== undefined) {
      const invite = await liveInviteByToken(pool, body.invite);
      if (!invite) throw new HttpError(410, "invite_gone");
      enforceNamed(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
      return { kind: "signup", inviteId: invite.id };
    }
    await requireAnyone(pool);
    enforceNamed(await budgetSpent(limits, limitKey.signupIp(ip), signups.ip), "signup:ip", req.log);
    enforceNamed(await budgetSpent(limits, limitKey.signupSite(), signups.site), "signup:site", req.log);
    return { kind: "anyone" };
  }

  /**
   * An account for whom the question names, linked, with no password and
   * the address the provider verified, signed in on this device. When
   * another tab made it first, this one signs in to it and spends no
   * invite, whatever that tab's answer left of the invite, the campaign's
   * seats or the budgets. The question is used up in the transaction that
   * makes the account, so a refusal that can pass, such as a spent budget or
   * an ended invite, leaves it for another try.
   */
  async function make(req: FastifyRequest, reply: FastifyReply, question: string, who: Named, body: NewAccount): Promise<SsoAnswered> {
    const already = await signIn(req, reply, question, who);
    if (already) return { kind: "sign_in", account: already };
    const { email } = who;
    if (email === null) throw new HttpError(403, "sso_no_email");
    const ip = limitIp(req, config);

    try {
      enforce(await limits.growingDelay(limitKey.signinIp(ip)), "signin:ip", req.log);
      const from = await lookUp(req, body);
      const made = await withTx(pool, async (tx) => {
        // Budgets, then the address's sign-up lock, then the campaign's and the accounts' (m1-accounts.md, section 4.9, rule 5).
        if (from.kind === "anyone") {
          enforceNamed(await limits.reserve(tx, limitKey.signupIp(ip), signups.ip.seconds, signups.ip.limit), "signup:ip", req.log);
          enforceNamed(await limits.reserve(tx, limitKey.signupSite(), signups.site.seconds, signups.site.limit), "signup:site", req.log);
          await requireAnyone(tx);
        } else {
          enforceNamed(await limits.reserve(tx, limitKey.redeemIp(ip), REDEEM_IP.seconds, REDEEM_IP.limit), "redeem:ip", req.log);
          if (from.kind === "campaign") {
            await reserveJoinBudgets(tx, limits, ip, from.campaignId, req.log);
            await requireNotClosed(tx, deps.email);
          }
        }
        await lockSignupAddress(tx, email);
        if ((await linkedAccount(tx, who)) !== null) throw new LinkChanged();
        if (from.kind === "signup" && !(await spendInviteUse(tx, from.inviteId))) throw new HttpError(410, "invite_gone");
        const id = await createAccount(tx, { email, displayName: body.displayName, passwordHash: null, confirmed: true });
        let joined = null;
        if (from.kind === "campaign") {
          await setScope(tx, { account: id });
          joined = await redeemInvite(tx, from.secret, from.campaignId, config.MEMBERS_PER_CAMPAIGN);
          if (!joined) throw new HttpError(410, "invite_gone");
        }
        await tx.query("delete from email_tokens where email = $1 and purpose = 'signup'", [email]);
        const session = await sessions.startSession(tx, req, id);
        const account = await readAccount(tx, id, deps.email);
        // Both were written in this transaction, under its own locks.
        if (!session || !account) throw new Error("a new account was not there in its own transaction");
        // After the lock of the account the browser was signed in to, as signIn() takes them, so two answers to one question never wait for each other.
        if (!(await keepMade(tx, question, session.id))) throw new HttpError(400, "sso_expired");
        // Another address of the same person's, in another tab, does not wait on this one's lock, so the key decides.
        // It comes last, after every account's lock, as it does for a link (./ssoLinks.ts), so neither waits for the other.
        if (!(await linkIdentity(tx, who, id))) throw new LinkChanged();
        return { session, account, joined };
      });
      sessions.setCookie(reply, made.session.token);
      const { id: accountId } = made.account;
      if (made.joined && from.kind === "campaign") {
        logJoinedSignUp(req.log, { accountId, sessionId: made.session.id, campaignId: from.campaignId, joined: made.joined, method: "sso" });
        return { kind: "sign_in", account: made.account, campaignId: from.campaignId };
      }
      req.log.info({ accountId, ...(from.kind === "signup" ? { inviteId: from.inviteId } : { open: true }) }, "account created");
      req.log.info({ accountId, sessionId: made.session.id, method: "sso" }, "signed in");
      return { kind: "sign_in", account: made.account };
    } catch (err) {
      if (!(err instanceof LinkChanged || err instanceof HttpError)) throw err;
      // What refused it may be what this same person's answer in another tab left, such as an invite's last use or a budget's last slot.
      const account = await signIn(req, reply, question, who).catch((second: unknown) => {
        // The first refusal is the one about what the person asked for.
        if (err instanceof HttpError && second instanceof HttpError) return null;
        throw second;
      });
      if (account) return { kind: "sign_in", account };
      if (err instanceof LinkChanged) throw new HttpError(400, "sso_expired");
      if (err.code === "email_taken") {
        await addressTaken(req, question, ip);
        throw new HttpError(409, "sso_email_taken");
      }
      throw err;
    }
  }

  /**
   * The failure row and the end of the question in one commit, under the
   * count's lock, so whoever tries addresses through a careless provider
   * meets the delay after 20, as at sign-up, and pays a trip for each. An
   * answer that finds the question gone counts nothing, so two sent at once
   * are one failure.
   */
  async function addressTaken(req: FastifyRequest, question: string, ip: string): Promise<void> {
    await withTx(pool, async (tx) => {
      enforce(await limits.lockedDelay(tx, limitKey.signinIp(ip)), "signin:ip", req.log);
      if (!(await useQuestion(tx, question))) throw new HttpError(400, "sso_expired");
      await limits.record(tx, [limitKey.signinIp(ip)]);
    });
  }

  return { signIn, make };
}
