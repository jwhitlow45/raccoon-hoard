import type { FastifyInstance } from "fastify";
import { FinishSignUpBody, InviteCheckBody, InviteSignUpBody, SignUpBody, type Account } from "#shared/accounts.ts";
import { createAccount, emailInUse, readAccount } from "../accounts/account.ts";
import { lockSignupAddress, readLink, ROUTE_PURPOSES, spendSignupLink } from "../accounts/emailLinks.ts";
import { liveInviteByToken, spendInviteUse } from "../accounts/invites.ts";
import { effectiveSignupMode, storedSignupMode } from "../accounts/signupMode.ts";
import { budgetSpent, limitIp, limitKey, MAIL_IP, REDEEM_IP, signupBudgets } from "../auth/budgets.ts";
import { clientIp } from "../auth/clientIp.ts";
import { enforce, enforceNamed, HttpError, parseBody } from "../auth/http.ts";
import { hashPassword } from "../auth/passwords.ts";
import { requireNewPassword } from "../auth/pwned.ts";
import { requireSolvedCheck } from "../auth/turnstile.ts";
import { withTx } from "../auth/tx.ts";
import { inviteMailBudget, mailInviteKey, type InviteMail } from "../mail/budgets.ts";
import { answerThenQueue, signupJob } from "../mail/jobs.ts";
import type { AuthDeps } from "./deps.ts";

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
 */
export async function registerSignUpRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits, mail } = deps;
  const signups = signupBudgets(config);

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
        const body = parseBody(SignUpBody, req.body);
        const ip = limitIp(req, config);
        let invite: InviteMail | null = null;
        if (body.invite !== undefined) {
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
          await requireSolvedCheck(config, deps.strict, body.turnstileToken, clientIp(req, config.TRUST_CF_CONNECTING_IP === "1"), req.log);
        }
        enforceNamed(await withTx(pool, (tx) => limits.reserve(tx, limitKey.mailIp(ip), MAIL_IP.seconds, MAIL_IP.limit)), "mail:ip", req.log);
        return answerThenQueue(reply, mail, signupJob(config.publicOrigin, body.email, invite), 202);
      });

      r.post("/api/sign-up/finish", async (req, reply): Promise<{ account: Account }> => {
        const body = parseBody(FinishSignUpBody, req.body);
        // Read without spending first, so a made-up token or an ended
        // invite answers before the hash and never takes a place in the queue.
        const link = await readLink(pool, body.token, ROUTE_PURPOSES.signup);
        if (!link) throw new HttpError(410, "link_gone");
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
          if (!spent || spent.inviteId !== inviteId) throw new HttpError(410, "link_gone");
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
        req.log.info({ accountId: made.account.id, sessionId: made.session.id }, "signed in");
        reply.code(201);
        return { account: made.account };
      });
      return;
    }

    r.post("/api/sign-up/invite", async (req, reply): Promise<{ account: Account }> => {
      const body = parseBody(InviteSignUpBody, req.body);
      const invite = await liveInviteByToken(pool, body.invite);
      if (!invite) throw new HttpError(410, "invite_gone");
      const ip = limitIp(req, config);
      enforce(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP), "redeem:ip", req.log);
      enforce(await limits.growingDelay(limitKey.signinIp(ip)), "signin:ip", req.log);
      await requireNewPassword(deps, body.password, { email: body.email, displayName: body.displayName }, req.log);
      // The check and its failure row under the key's lock, so a burst
      // probing addresses at once meets the delay after exactly 20 taken
      // answers, as a hashed sign-in does (section 4.8).
      const taken = await withTx(pool, async (tx) => {
        enforce(await limits.lockedDelay(tx, limitKey.signinIp(ip)), "signin:ip", req.log);
        if (!(await emailInUse(tx, body.email))) return false;
        await limits.record(tx, [limitKey.signinIp(ip)]);
        return true;
      });
      if (taken) throw new HttpError(409, "email_taken");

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
      req.log.info({ accountId: made.account.id, sessionId: made.session.id }, "signed in");
      reply.code(201);
      return { account: made.account };
    });
  });
}
