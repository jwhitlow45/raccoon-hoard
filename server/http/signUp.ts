import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { carriesCampaignInvite, FinishSignUpBody, InviteCheckBody, InviteSignUpBody, SignUpBody, type SignedUp } from "#shared/accounts.ts";
import type { z } from "zod";
import { createAccount, emailInUse, readAccount } from "../accounts/account.ts";
import { lockSignupAddress, readLink, ROUTE_PURPOSES, spendSignupLink } from "../accounts/emailLinks.ts";
import { liveInviteByToken, spendInviteUse } from "../accounts/invites.ts";
import { effectiveSignupMode, storedSignupMode } from "../accounts/signupMode.ts";
import { budgetSpent, limitIp, limitKey, MAIL_IP, REDEEM_IP, signupBudgets } from "../auth/budgets.ts";
import { enforce, enforceNamed, HttpError, parseBody } from "../auth/http.ts";
import { hashPassword } from "../auth/passwords.ts";
import { requireNewPassword } from "../auth/pwned.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { requireSolvedCheck, turnstileRemoteIp } from "../auth/turnstile.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import { inviteKey, inviteSecret, JOIN_CAMPAIGN, JOIN_IP, redeemInvite, redeemSignupInvite, signupLinkInvite, type InviteSecret, type Redeemed } from "../campaigns/invites.ts";
import { setScope } from "../campaigns/scope.ts";
import { INVITED_BY, inviteMailBudget, mailInvitedByKey, mailInviteKey, type InviteMail } from "../mail/budgets.ts";
import { answerThenQueue, signupJob } from "../mail/jobs.ts";
import type { AuthDeps } from "./deps.ts";
import { campaignInviteChecks } from "./invites.ts";

type FinishSignUpOutput = z.output<typeof FinishSignUpBody>;
type InviteSignUpOutput = z.output<typeof InviteSignUpBody>;

/** The campaign invite a sign-up body carries, as the invite routes read one, or null for none. */
export function campaignInviteOf(body: { campaignInvite?: string; campaignCode?: string }): InviteSecret | null {
  if (!carriesCampaignInvite(body)) return null;
  return inviteSecret(body.campaignCode !== undefined ? { code: body.campaignCode } : { invite: body.campaignInvite ?? "" });
}

/**
 * Closed sign-up takes campaign invites for existing accounts only, so a
 * sign-up that carries one is refused before the invite or the address is
 * read (D-261129-13), and again in the transaction that would make the
 * account, since the owner can close sign-up meanwhile.
 */
export async function requireNotClosed(q: Queryable, email: boolean): Promise<void> {
  if (effectiveSignupMode(await storedSignupMode(q), email) === "closed") throw new HttpError(403, "signup_closed");
}

/**
 * The join budgets a sign-up from a campaign invite spends beside
 * `redeem:ip` (section 7): read before the hash, so a request they would
 * refuse costs none, and reserved in the transaction that makes the
 * account. Each is the client address's or the campaign's own count, so
 * the answer names it, as a join's does.
 */
export async function joinBudgetsLeft(limits: SlowLimits, ip: string, campaignId: string, log: Pick<FastifyBaseLogger, "info">): Promise<void> {
  enforceNamed(await budgetSpent(limits, inviteKey.joinIp(ip), JOIN_IP), "join:ip", log);
  enforceNamed(await budgetSpent(limits, inviteKey.joinCampaign(campaignId), JOIN_CAMPAIGN), "join:campaign", log);
}

export async function reserveJoinBudgets(tx: Queryable, limits: SlowLimits, ip: string, campaignId: string, log: Pick<FastifyBaseLogger, "info">): Promise<void> {
  enforceNamed(await limits.reserve(tx, inviteKey.joinIp(ip), JOIN_IP.seconds, JOIN_IP.limit), "join:ip", log);
  enforceNamed(await limits.reserve(tx, inviteKey.joinCampaign(campaignId), JOIN_CAMPAIGN.seconds, JOIN_CAMPAIGN.limit), "join:campaign", log);
}

/** The lines a sign-up that joined a campaign writes once it commits: the account, the join and the session, by ID only (Appendix I). */
export function logJoinedSignUp(log: Pick<FastifyBaseLogger, "info">, made: { accountId: string; sessionId: string; campaignId: string; joined: Redeemed; method: "password" | "sso" }): void {
  log.info({ accountId: made.accountId, campaignInviteId: made.joined.inviteId }, "account created");
  log.info({ campaignId: made.campaignId, accountId: made.accountId, role: made.joined.role, inviteId: made.joined.inviteId }, "member joined");
  log.info({ accountId: made.accountId, sessionId: made.sessionId, method: made.method }, "signed in");
}

/**
 * Sign-up (docs/design/m1-accounts.md, sections 3, 4.2 and 4.9).
 *
 * With email, sign-up starts from the address alone (D-261129-12):
 * `POST /api/sign-up` answers `202 {}` once the invite, or the open mode
 * with its Turnstile check, and the client address's budgets pass, and
 * only then queues the job that looks the address up and mails a sign-up
 * link, or "you already have an account" to an address with one. So the
 * answer and its time are the same either way. The link's page makes the
 * account, already confirmed, through `POST /api/sign-up/finish`.
 *
 * Without email, the invite, the address, the name and the password come
 * in one form and the account is made at once, signed in, with its address
 * never confirmed. Such a server cannot hide which addresses have
 * accounts, since it has no other way to say one is taken, so it is never
 * open (the assurance case's Security decisions, item 3). Reaching the
 * answer takes an invite, and each `email_taken` counts as a failure from
 * the client's address, under that count's lock.
 *
 * A campaign invite, by link or code, takes the place of a sign-up invite
 * (docs/design/m2-campaigns.md, sections 5.3, 5.7 and 7, D-261201-12): it
 * is checked as the invite check route checks one, with its failures
 * counted under `invite:ip` and, for a code, `invite:site`, and the
 * account joins its campaign in the transaction that makes it, so an
 * invite that ended or a full campaign makes no account. Closed sign-up
 * refuses one before reading it, since closed sign-up lets campaign
 * invites take existing accounts only (D-261129-13). The link it mails
 * carries the invite's ID, so it finishes on any device, and its mail
 * spends the invite's own budget and its maker's, never the owner's
 * `mail:invited` (D-261201-98).
 */
export async function registerSignUpRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits, mail } = deps;
  const signups = signupBudgets(config);
  const campaignInvites = campaignInviteChecks(deps);
  /** Without them an account made here could not sign in, so invites go through the provider (docs/design/sso.md, section 3.4). */
  const requirePasswords = () => {
    if (!config.passwordLogin) throw new HttpError(403, "password_login_off");
  };

  await app.register(async (r) => {
    // Whether a link's invite still works, before the page asks for
    // anything. It spends nothing, so a mail scanner that opens the link
    // changes nothing.
    r.post("/api/sign-up-invites/check", async (req, reply) => {
      const { invite } = parseBody(InviteCheckBody, req.body);
      if (!(await liveInviteByToken(pool, invite))) throw new HttpError(410, "invite_gone");
      return reply.code(204).send();
    });

    if (mail) {
      r.post("/api/sign-up", async (req, reply) => {
        requirePasswords();
        const body = parseBody(SignUpBody, req.body);
        const ip = limitIp(req, config);
        let invite: InviteMail | null = null;
        const campaignInvite = campaignInviteOf(body);
        if (campaignInvite !== null) {
          await requireNotClosed(pool, true);
          // Checked, never spent, as the invite check route checks it,
          // before anything reads the address (section 5.7).
          const found = await campaignInvites.preview(req, campaignInvite, body.turnstileToken, { accountId: null });
          invite = { id: found.inviteId, maxUses: found.maxUses, campaign: { madeBy: found.madeBy } };
          // The invite's own mail budget and its maker's (D-261201-104),
          // read here and taken when the link is sent. Both answer as the
          // invite's own, so the page says what it says for a sign-up invite.
          enforceNamed(await budgetSpent(limits, mailInviteKey(invite.id), inviteMailBudget(invite.maxUses)), "mail:invite", req.log);
          enforceNamed(await budgetSpent(limits, mailInvitedByKey(found.madeBy), INVITED_BY), "mail:invite", req.log);
        } else if (body.invite !== undefined) {
          // Checked, never spent: its ID rides on the link, and the finish spends a use.
          invite = await liveInviteByToken(pool, body.invite);
          if (!invite) throw new HttpError(410, "invite_gone");
          // The invite's own mail budget (D-261129-39), read here and taken
          // when the link is sent. The answer names it, since it is about
          // the invite the request carries, never about the address.
          enforceNamed(await budgetSpent(limits, mailInviteKey(invite.id), inviteMailBudget(invite.maxUses)), "mail:invite", req.log);
        } else {
          if (effectiveSignupMode(await storedSignupMode(pool), true) !== "open") throw new HttpError(403, "signup_closed");
          // Read, not taken: the link takes them when it makes the account,
          // and a request they would refuse there never costs an email.
          enforceNamed(await budgetSpent(limits, limitKey.signupIp(ip), signups.ip), "signup:ip", req.log);
          enforceNamed(await budgetSpent(limits, limitKey.signupSite(), signups.site), "signup:site", req.log);
          // A solved Turnstile check when it is configured (section 6):
          // after the open sign-up limits, so a client they refuse never
          // costs a round trip to Cloudflare, before the mail budget, and
          // before anything reads the address. An invite needs none.
          await requireSolvedCheck(config, deps.strict, body.turnstileToken, turnstileRemoteIp(req, config), req.log);
        }
        enforceNamed(await withTx(pool, (tx) => limits.reserve(tx, limitKey.mailIp(ip), MAIL_IP.seconds, MAIL_IP.limit)), "mail:ip", req.log);
        return answerThenQueue(reply, mail, signupJob(config, body.email, invite), 202);
      });

      r.post("/api/sign-up/finish", async (req, reply): Promise<SignedUp> => {
        requirePasswords();
        const body = parseBody(FinishSignUpBody, req.body);
        // Read without spending first, so a made-up token or an ended
        // invite answers before the hash and never takes a place in the queue.
        const link = await readLink(pool, body.token, ROUTE_PURPOSES.signup);
        if (!link) throw new HttpError(410, "link_gone");
        if (link.campaignInviteId !== null) return finishFromCampaignInvite(req, reply, body, link.email);
        if (link.invite && !link.invite.live) throw new HttpError(410, "invite_gone");
        const inviteId = link.invite?.id ?? null;
        const ip = limitIp(req, config);
        if (inviteId !== null) {
          enforceNamed(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
        } else {
          if (effectiveSignupMode(await storedSignupMode(pool), true) !== "open") throw new HttpError(403, "signup_closed");
          enforceNamed(await budgetSpent(limits, limitKey.signupIp(ip), signups.ip), "signup:ip", req.log);
          enforceNamed(await budgetSpent(limits, limitKey.signupSite(), signups.site), "signup:site", req.log);
        }
        await requireNewPassword(deps, body.password, { email: link.email, displayName: body.displayName }, req.log);
        const passwordHash = await hashPassword(hasher, body.password);

        const made = await withTx(pool, async (tx) => {
          // Budgets first, the specific before the site-wide, then the
          // address's sign-up lock (section 4.9, rule 5).
          if (inviteId !== null) {
            enforceNamed(await limits.reserve(tx, limitKey.redeemIp(ip), REDEEM_IP.seconds, REDEEM_IP.limit), "redeem:ip", req.log);
          } else {
            if (effectiveSignupMode(await storedSignupMode(tx), true) !== "open") throw new HttpError(403, "signup_closed");
            enforceNamed(await limits.reserve(tx, limitKey.signupIp(ip), signups.ip.seconds, signups.ip.limit), "signup:ip", req.log);
            enforceNamed(await limits.reserve(tx, limitKey.signupSite(), signups.site.seconds, signups.site.limit), "signup:site", req.log);
          }
          await lockSignupAddress(tx, link.email);
          const spent = await spendSignupLink(tx, body.token);
          // A row is deleted on use and never changed, so one still there carries what the read saw.
          if (!spent || spent.inviteId !== inviteId || spent.campaignInviteId !== null) throw new HttpError(410, "link_gone");
          if (inviteId !== null && !(await spendInviteUse(tx, inviteId))) throw new HttpError(410, "invite_gone");
          // The link proved the address, so it is confirmed from the start.
          const id = await createAccount(tx, { email: spent.email, displayName: body.displayName, passwordHash, confirmed: true });
          await tx.query("delete from email_tokens where email = $1 and purpose = 'signup'", [spent.email]);
          const session = await sessions.startSession(tx, req, id);
          const account = await readAccount(tx, id, deps.email);
          // Both were written in this transaction, under its own locks.
          if (!session || !account) throw new Error("a new account was not there in its own transaction");
          return { session, account };
        });
        sessions.setCookie(reply, made.session.token);
        req.log.info({ accountId: made.account.id, ...(inviteId !== null ? { inviteId } : { open: true }) }, "account created");
        req.log.info({ accountId: made.account.id, sessionId: made.session.id, method: "password" }, "signed in");
        reply.code(201);
        return { account: made.account };
      });

      /**
       * The finish of a link that carries a campaign invite (section 5.3):
       * the invite read without spending it, the budgets, the hash, then
       * one transaction that makes the account, confirmed, joins it to the
       * campaign with `hoard_redeem_signup_invite()` and spends the link,
       * so an invite that ended or a full campaign makes no account. The
       * locks come in section 5.8's order: the budgets, the address's
       * sign-up lock, the campaign's, then the new account's row.
       */
      async function finishFromCampaignInvite(req: FastifyRequest, reply: FastifyReply, body: FinishSignUpOutput, email: string): Promise<SignedUp> {
        await requireNotClosed(pool, true);
        const invite = await signupLinkInvite(pool, body.token);
        // The function finds nothing for an invite that ended, and also for
        // a link spent since the route read it, as by the other of two
        // finishes of one link, which must answer as a spent link does.
        if (!invite) throw new HttpError(410, (await readLink(pool, body.token, ROUTE_PURPOSES.signup)) ? "invite_gone" : "link_gone");
        const campaignId = invite.campaign.id;
        const ip = limitIp(req, config);
        enforceNamed(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
        await joinBudgetsLeft(limits, ip, campaignId, req.log);
        await requireNewPassword(deps, body.password, { email, displayName: body.displayName }, req.log);
        const passwordHash = await hashPassword(hasher, body.password);

        const made = await withTx(pool, async (tx) => {
          enforceNamed(await limits.reserve(tx, limitKey.redeemIp(ip), REDEEM_IP.seconds, REDEEM_IP.limit), "redeem:ip", req.log);
          await reserveJoinBudgets(tx, limits, ip, campaignId, req.log);
          await requireNotClosed(tx, true);
          await lockSignupAddress(tx, email);
          // Read again under the address's lock, which every finish of a
          // link to the address takes, so of two finishes of one link the
          // second finds it gone, as when the link is spent first.
          const still = await readLink(tx, body.token, ROUTE_PURPOSES.signup);
          if (!still || still.campaignInviteId !== invite.inviteId) throw new HttpError(410, "link_gone");
          // The link proved the address, so it is confirmed from the start.
          const id = await createAccount(tx, { email, displayName: body.displayName, passwordHash, confirmed: true });
          await setScope(tx, { account: id });
          // The link must still be there for the redemption to find its invite, so it goes after.
          const joined = await redeemSignupInvite(tx, body.token, config.MEMBERS_PER_CAMPAIGN);
          if (!joined) throw new HttpError(410, "invite_gone");
          await tx.query("delete from email_tokens where email = $1 and purpose = 'signup'", [email]);
          const session = await sessions.startSession(tx, req, id);
          const account = await readAccount(tx, id, deps.email);
          // Each was written in this transaction, under its own locks.
          if (!session || !account) throw new Error("a new account was not there in its own transaction");
          return { session, account, joined };
        });
        sessions.setCookie(reply, made.session.token);
        logJoinedSignUp(req.log, { accountId: made.account.id, sessionId: made.session.id, campaignId, joined: made.joined, method: "password" });
        reply.code(201);
        return { account: made.account, campaignId };
      }
      return;
    }

    r.post("/api/sign-up/invite", async (req, reply): Promise<SignedUp> => {
      requirePasswords();
      const body = parseBody(InviteSignUpBody, req.body);
      const campaignInvite = campaignInviteOf(body);
      if (campaignInvite !== null) return signUpFromCampaignInvite(req, reply, body, campaignInvite);
      const invite = await liveInviteByToken(pool, body.invite ?? "");
      if (!invite) throw new HttpError(410, "invite_gone");
      const ip = limitIp(req, config);
      enforce(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
      enforce(await limits.growingDelay(limitKey.signinIp(ip)), "signin:ip", req.log);
      await requireNewPassword(deps, body.password, { email: body.email, displayName: body.displayName }, req.log);
      await requireAddressFree(ip, body.email, req.log);

      const passwordHash = await hashPassword(hasher, body.password);
      let made;
      try {
        made = await withTx(pool, async (tx) => {
          enforce(await limits.reserve(tx, limitKey.redeemIp(ip), REDEEM_IP.seconds, REDEEM_IP.limit), "redeem:ip", req.log);
          if (!(await spendInviteUse(tx, invite.id))) throw new HttpError(410, "invite_gone");
          const id = await createAccount(tx, { email: body.email, displayName: body.displayName, passwordHash });
          const session = await sessions.startSession(tx, req, id);
          const account = await readAccount(tx, id, deps.email);
          // Both were written in this transaction, under its own locks.
          if (!session || !account) throw new Error("a new account was not there in its own transaction");
          return { session, account };
        });
      } catch (err) {
        // Two tabs racing to one address: the second meets the unique key.
        // It passed the locked check and a hash, so the hashing queue
        // bounds these as it bounds sign-in failures.
        if (err instanceof HttpError && err.code === "email_taken") await limits.record(pool, [limitKey.signinIp(ip)]);
        throw err;
      }
      sessions.setCookie(reply, made.session.token);
      req.log.info({ accountId: made.account.id, inviteId: invite.id }, "account created");
      req.log.info({ accountId: made.account.id, sessionId: made.session.id, method: "password" }, "signed in");
      reply.code(201);
      return { account: made.account };
    });

    /**
     * The check and its failure row under the key's lock, so a burst
     * probing addresses at once meets the delay after exactly 20 taken
     * answers, as a hashed sign-in does (section 4.8).
     */
    async function requireAddressFree(ip: string, email: string, log: Pick<FastifyBaseLogger, "info">): Promise<void> {
      const taken = await withTx(pool, async (tx) => {
        enforce(await limits.lockedDelay(tx, limitKey.signinIp(ip)), "signin:ip", log);
        if (!(await emailInUse(tx, email))) return false;
        await limits.record(tx, [limitKey.signinIp(ip)]);
        return true;
      });
      if (taken) throw new HttpError(409, "email_taken");
    }

    /**
     * Sign-up from a campaign invite on a server without email (section
     * 5.3): milestone 1's order, with the campaign invite checked as the
     * invite check route checks it, for the campaign its preview showed,
     * then the mode, `redeem:ip` and the join budgets, the client
     * address's sign-in delay, the password rules, the address, the hash,
     * and one transaction that makes the account and joins it to the
     * campaign with `hoard_redeem_invite()`, so an invite that ended or a
     * full campaign makes no account. An address with an account answers
     * `409 email_taken`, as for a sign-up invite, and its owner signs in
     * and joins.
     */
    async function signUpFromCampaignInvite(req: FastifyRequest, reply: FastifyReply, body: InviteSignUpOutput, secret: InviteSecret): Promise<SignedUp> {
      await requireNotClosed(pool, false);
      const found = await campaignInvites.preview(req, secret, body.turnstileToken, { accountId: null, campaignId: body.campaignId ?? "" });
      const campaignId = found.campaign.id;
      const ip = limitIp(req, config);
      enforce(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
      await joinBudgetsLeft(limits, ip, campaignId, req.log);
      enforce(await limits.growingDelay(limitKey.signinIp(ip)), "signin:ip", req.log);
      await requireNewPassword(deps, body.password, { email: body.email, displayName: body.displayName }, req.log);
      await requireAddressFree(ip, body.email, req.log);

      const passwordHash = await hashPassword(hasher, body.password);
      let made;
      try {
        made = await withTx(pool, async (tx) => {
          enforce(await limits.reserve(tx, limitKey.redeemIp(ip), REDEEM_IP.seconds, REDEEM_IP.limit), "redeem:ip", req.log);
          await reserveJoinBudgets(tx, limits, ip, campaignId, req.log);
          await requireNotClosed(tx, false);
          const id = await createAccount(tx, { email: body.email, displayName: body.displayName, passwordHash });
          await setScope(tx, { account: id });
          const joined = await redeemInvite(tx, secret, campaignId, config.MEMBERS_PER_CAMPAIGN);
          if (!joined) throw new HttpError(410, "invite_gone");
          const session = await sessions.startSession(tx, req, id);
          const account = await readAccount(tx, id, deps.email);
          // Each was written in this transaction, under its own locks.
          if (!session || !account) throw new Error("a new account was not there in its own transaction");
          return { session, account, joined };
        });
      } catch (err) {
        // Two tabs racing to one address, as for a sign-up invite.
        if (err instanceof HttpError && err.code === "email_taken") await limits.record(pool, [limitKey.signinIp(ip)]);
        throw err;
      }
      sessions.setCookie(reply, made.session.token);
      logJoinedSignUp(req.log, { accountId: made.account.id, sessionId: made.session.id, campaignId, joined: made.joined, method: "password" });
      reply.code(201);
      return { account: made.account, campaignId };
    }
  });
}
