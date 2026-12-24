import type { FastifyInstance, FastifyReply } from "fastify";
import { ConfirmBody, ForgotBody, LinkCheckBody, ResetBody, type Account, type LinkInfo } from "#shared/accounts.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { readAccount, setEmail } from "../accounts/account.ts";
import { readLink, ROUTE_PURPOSES, spendAccountLink } from "../accounts/emailLinks.ts";
import { budgetSpent, limitIp, limitKey, MAIL_IP } from "../auth/budgets.ts";
import { enforce, enforceNamed, HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { hashPassword } from "../auth/passwords.ts";
import { requireNewPassword } from "../auth/pwned.ts";
import { endSessions } from "../auth/sessions.ts";
import { afterCommit, withTx } from "../auth/tx.ts";
import { signupLinkInvite } from "../campaigns/invites.ts";
import { mailAccountKey, MAIL_BUDGETS } from "../mail/budgets.ts";
import { answerThenQueue, confirmJob, noticeJob, resetJob } from "../mail/jobs.ts";
import { linkOf, unlink } from "../sso/identities.ts";
import type { AuthDeps } from "./deps.ts";

/**
 * Email links and the flows they finish (docs/design/m1-accounts.md,
 * sections 3, 4.1, 4.5 and 4.6): the check every link's page makes before
 * it asks for anything, **Forgot password**, the reset itself,
 * confirmation, the email change a change link finishes, and the confirm
 * banner's **Send link**.
 *
 * A link's page acts only on a tap, and the check spends nothing, so a
 * mail scanner that opens a link changes nothing. A token of any wrong
 * shape answers as an unknown one, and every refusal of a link is one
 * `410 link_gone`, whatever the reason. Reset and confirmation work on a
 * server without email too, for the reset links the admin command prints.
 */
export async function registerEmailLinkRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits, mail } = deps;
  const rules = { ownersResetOnly: !config.passwordLogin };

  await app.register(async (r) => {
    r.post("/api/email-links/check", async (req): Promise<LinkInfo> => {
      const { token, purpose } = parseBody(LinkCheckBody, req.body);
      const link = await readLink(pool, token, ROUTE_PURPOSES[purpose], rules);
      if (!link) throw new HttpError(410, "link_gone");
      if (link.invite && !link.invite.live) throw new HttpError(410, "invite_gone");
      if (link.campaignInviteId !== null) {
        // The campaign invite is read past the policies by the link's own
        // secret, and an ended one says so in its own words, which only
        // this link's holder, who asked for it from that invite, sees
        // (docs/design/m2-campaigns.md, section 5.3).
        const invite = await signupLinkInvite(pool, token);
        // Nothing found can also be a link spent since the first read, by a
        // finish, which answers as a spent link, not as an ended invite.
        if (!invite && !(await readLink(pool, token, ROUTE_PURPOSES[purpose]))) throw new HttpError(410, "link_gone");
        if (!invite) throw new HttpError(410, "invite_gone", { extra: { campaign: true } });
        return { email: link.email, invite: true, campaign: invite.campaign };
      }
      const linked = config.sso !== null && purpose === "reset" && link.userId !== null && (await linkOf(pool, link.userId, config.sso.issuer)) !== null;
      return { email: link.email, invite: link.invite !== null, ...(linked ? { linked } : {}) };
    });

    // The new password is checked against the account's own address and
    // name, then hashed, before the transaction, which spends the link at
    // the account's current epoch and address and ends every session.
    // The person then signs in with the new password (D-261129-24). With
    // passwords off it could not sign in, so the owner's link, the only one
    // taken then, signs this browser in (docs/design/sso.md, D-261223-505).
    r.post("/api/password/reset", async (req, reply): Promise<{ account: Account } | FastifyReply> => {
      const { token, password } = parseBody(ResetBody, req.body);
      const link = await readLink(pool, token, ROUTE_PURPOSES.reset, rules);
      const account = link?.userId ? await readAccount(pool, link.userId, deps.email) : null;
      if (!link || !account) throw new HttpError(410, "link_gone");
      await requireNewPassword(deps, password, { email: account.email, displayName: account.displayName }, req.log);
      const passwordHash = await hashPassword(hasher, password);

      const signedIn = await withTx(pool, async (tx) => {
        // First, since it locks the accounts of the session this browser had and of its new one in their order.
        const session = config.passwordLogin ? null : await sessions.startSession(tx, req, account.id);
        const { rows } = await tx.query<{ email: string }>("select email from users where id = $1 for update", [account.id]);
        const locked = rows[0];
        if (!locked || !(await spendAccountLink(tx, token, ROUTE_PURPOSES.reset, account.id, rules))) throw new HttpError(410, "link_gone");
        // A new epoch voids every link and every check made before this one (section 4.1).
        await tx.query("update users set password_hash = $2, auth_epoch = auth_epoch + 1 where id = $1", [account.id, passwordHash]);
        await tx.query("delete from email_tokens where user_id = $1 and purpose in ('reset', 'email_change') and used_at is null", [account.id]);
        await endSessions(tx, account.id, session ? { allBut: session.id } : { all: true }, "reset", req.log);
        // Whoever holds the mailbox takes the account back, from somebody who linked it too (docs/design/sso.md, D-261223-512).
        if (await unlink(tx, account.id)) afterCommit(tx, () => req.log.info({ accountId: account.id }, "sso unlinked"));
        afterCommit(tx, () => req.log.info({ accountId: account.id }, "password reset"));
        // At the commit, not after the answer, so a client that hangs up cannot keep the notice from going (section 5).
        if (mail) afterCommit(tx, () => mail.enqueue(noticeJob(config, "password_reset", { id: account.id, email: locked.email })));
        const now = session && (await readAccount(tx, account.id, deps.email));
        return session && now ? { session, account: now } : null;
      });
      if (signedIn === null) return reply.code(204).send();
      sessions.setCookie(reply, signedIn.session.token);
      req.log.info({ accountId: account.id, sessionId: signedIn.session.id, method: "reset" }, "signed in");
      return { account: signedIn.account };
    });

    // A tap on **Confirm** spends the link under the account's lock. It
    // signs nobody in, so the page works on any device, signed in or not.
    // A confirmation link confirms the address it went to. An email change
    // link moves the account there, confirmed, with a new epoch, and ends
    // every session but the one that asked, so a device signed in with a
    // stolen cookie loses the account with the old address. An address
    // another account took since the link went out answers `409
    // email_taken` and changes nothing: only that address's mailbox holds
    // the link, so the answer tells nobody else anything.
    r.post("/api/email/confirm", async (req) => {
      const { token } = parseBody(ConfirmBody, req.body);
      const link = await readLink(pool, token, ROUTE_PURPOSES.confirm);
      const accountId = link?.userId;
      if (!accountId) throw new HttpError(410, "link_gone");
      const done = await withTx(pool, async (tx) => {
        const { rows } = await tx.query<{ email: string }>("select email from users where id = $1 for update", [accountId]);
        const spent = await spendAccountLink(tx, token, ROUTE_PURPOSES.confirm, accountId);
        const from = rows[0]?.email;
        if (!spent || from === undefined) throw new HttpError(410, "link_gone");
        if (spent.purpose === "confirm") {
          await tx.query("update users set email_confirmed_at = coalesce(email_confirmed_at, now()) where id = $1", [accountId]);
          afterCommit(tx, () => req.log.info({ accountId }, "email confirmed"));
          return spent.email;
        }
        // The spend found the asking session live, so it is there.
        if (spent.sessionId === null) throw new Error("a spent email change link has no asking session");
        await setEmail(tx, accountId, spent.email, { confirmed: true });
        await tx.query("delete from email_tokens where user_id = $1 and purpose in ('reset', 'confirm', 'email_change') and used_at is null", [accountId]);
        await endSessions(tx, accountId, { allBut: spent.sessionId }, "email_change", req.log);
        afterCommit(tx, () => req.log.info({ accountId }, "email changed"));
        // The notice goes to the address the account left, which its owner
        // may still read, at the commit, so a client that hangs up cannot
        // keep it from going (section 5).
        if (mail) afterCommit(tx, () => mail.enqueue(noticeJob(config, "email_changed", { id: accountId, email: from })));
        return spent.email;
      });
      return { email: done };
    });

    if (!mail) return;

    // The same `202 {}` once the body and the client address's mail budget
    // pass, whether or not an account uses the address. The queue then
    // looks it up, and sends a reset link only to an address with an
    // account (section 4.5).
    r.post("/api/password/forgot", async (req, reply) => {
      if (!config.passwordLogin) throw new HttpError(403, "password_login_off");
      const { email } = parseBody(ForgotBody, req.body);
      const ip = limitIp(req, config);
      enforceNamed(await withTx(pool, (tx) => limits.reserve(tx, limitKey.mailIp(ip), MAIL_IP.seconds, MAIL_IP.limit)), "mail:ip", req.log);
      return answerThenQueue(reply, mail, resetJob(config.publicOrigin, email), 202);
    });

    // The account's own allowance is read before the answer, since only
    // the account's own session can reach it, and taken when the link is
    // sent (D-261129-27).
    r.post("/api/email/confirm/send", async (req, reply) => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const account = await readAccount(pool, session.accountId, deps.email);
      if (!account) throw new HttpError(401, "no_session");
      enforce(await budgetSpent(limits, mailAccountKey(account.id), MAIL_BUDGETS.account), "mail:account", req.log);
      return answerThenQueue(reply, mail, confirmJob(config.publicOrigin, { id: account.id, email: account.email }), 202);
    });
  });
}
