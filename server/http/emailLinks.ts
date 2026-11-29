import type { FastifyInstance } from "fastify";
import { ConfirmBody, ForgotBody, LinkCheckBody, ResetBody, type LinkInfo } from "#shared/accounts.ts";
import { readAccount } from "../accounts/account.ts";
import { readLink, ROUTE_PURPOSES, spendAccountLink } from "../accounts/emailLinks.ts";
import { budgetSpent, limitIp, limitKey, MAIL_IP } from "../auth/budgets.ts";
import { enforce, enforceNamed, HttpError, parseBody, requireSession } from "../auth/http.ts";
import { hashPassword, newPasswordProblem } from "../auth/passwords.ts";
import { endSessions } from "../auth/sessions.ts";
import { afterCommit, withTx } from "../auth/tx.ts";
import { mailAccountKey, MAIL_BUDGETS } from "../mail/budgets.ts";
import { answerThenQueue, confirmJob, noticeJob, resetJob } from "../mail/jobs.ts";
import type { AuthDeps } from "./deps.ts";

/**
 * Email links and the flows they finish (docs/design/m1-accounts.md,
 * sections 3, 4.1 and 4.5): the check every link's page makes before it
 * asks for anything, **Forgot password**, the reset itself, confirmation
 * and the confirm banner's **Send link**.
 *
 * A link's page acts only on a tap, and the check spends nothing, so a
 * mail scanner that opens a link changes nothing. A token of any wrong
 * shape answers as an unknown one, and every refusal of a link is one
 * `410 link_gone`, whatever the reason. Reset and confirmation work on a
 * server without email too, for the reset links the admin command prints.
 */
export async function registerEmailLinkRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits, mail } = deps;

  await app.register(async (r) => {
    r.post("/api/email-links/check", async (req): Promise<LinkInfo> => {
      const { token, purpose } = parseBody(LinkCheckBody, req.body);
      const link = await readLink(pool, token, ROUTE_PURPOSES[purpose]);
      if (!link) throw new HttpError(410, "link_gone");
      if (link.invite && !link.invite.live) throw new HttpError(410, "invite_gone");
      return { email: link.email, invite: link.invite !== null };
    });

    // The new password is checked against the account's own address and
    // name, then hashed, before the transaction, which spends the link at
    // the account's current epoch and address and ends every session.
    // The person then signs in with the new password (D-261129-24).
    r.post("/api/password/reset", async (req, reply) => {
      const { token, password } = parseBody(ResetBody, req.body);
      const link = await readLink(pool, token, ROUTE_PURPOSES.reset);
      const account = link?.userId ? await readAccount(pool, link.userId, deps.email) : null;
      if (!link || !account) throw new HttpError(410, "link_gone");
      const problem = newPasswordProblem(password, { email: account.email, displayName: account.displayName });
      if (problem !== null) throw new HttpError(400, "password_rejected", { extra: { reason: problem } });
      const passwordHash = await hashPassword(hasher, password);

      const reset = await withTx(pool, async (tx) => {
        const { rows } = await tx.query<{ email: string }>("select email from users where id = $1 for update", [account.id]);
        const locked = rows[0];
        if (!locked || !(await spendAccountLink(tx, token, ROUTE_PURPOSES.reset, account.id))) throw new HttpError(410, "link_gone");
        // A new epoch voids every link and every check made before this one (section 4.1).
        await tx.query("update users set password_hash = $2, auth_epoch = auth_epoch + 1 where id = $1", [account.id, passwordHash]);
        await tx.query("delete from email_tokens where user_id = $1 and purpose in ('reset', 'email_change') and used_at is null", [account.id]);
        await endSessions(tx, account.id, { all: true }, "reset", req.log);
        afterCommit(tx, () => req.log.info({ accountId: account.id }, "password reset"));
        return { id: account.id, email: locked.email };
      });
      if (mail) return answerThenQueue(reply, mail, noticeJob(config.publicOrigin, "password_reset", reset), 204);
      return reply.code(204).send();
    });

    // A tap on **Confirm** spends the link under the account's lock. It
    // signs nobody in, so the page works on any device, signed in or not.
    r.post("/api/email/confirm", async (req): Promise<{ email: string }> => {
      const { token } = parseBody(ConfirmBody, req.body);
      const link = await readLink(pool, token, ROUTE_PURPOSES.confirm);
      const accountId = link?.userId;
      if (!accountId) throw new HttpError(410, "link_gone");
      const email = await withTx(pool, async (tx) => {
        await tx.query("select 1 from users where id = $1 for update", [accountId]);
        const spent = await spendAccountLink(tx, token, ROUTE_PURPOSES.confirm, accountId);
        if (!spent) throw new HttpError(410, "link_gone");
        await tx.query("update users set email_confirmed_at = coalesce(email_confirmed_at, now()) where id = $1", [accountId]);
        afterCommit(tx, () => req.log.info({ accountId }, "email confirmed"));
        return spent.email;
      });
      return { email };
    });

    if (!mail) return;

    // The same `202 {}` once the body and the client address's mail budget
    // pass, whether or not an account uses the address. The queue then
    // looks it up, and sends a reset link only to an address with an
    // account (section 4.5).
    r.post("/api/password/forgot", async (req, reply) => {
      const { email } = parseBody(ForgotBody, req.body);
      const ip = limitIp(req, config);
      enforceNamed(await withTx(pool, (tx) => limits.reserve(tx, limitKey.mailIp(ip), MAIL_IP.seconds, MAIL_IP.limit)), "mail:ip", req.log);
      return answerThenQueue(reply, mail, resetJob(config.publicOrigin, email), 202);
    });

    // The account's own allowance is read before the answer, since only
    // the account's own session can reach it, and taken when the link is
    // sent (D-261129-27).
    r.post("/api/email/confirm/send", async (req, reply) => {
      const session = await requireSession(sessions, req, reply);
      const account = await readAccount(pool, session.accountId, deps.email);
      if (!account) throw new HttpError(401, "no_session");
      enforce(await budgetSpent(limits, mailAccountKey(account.id), MAIL_BUDGETS.account), "mail:account", req.log);
      return answerThenQueue(reply, mail, confirmJob(config.publicOrigin, { id: account.id, email: account.email }), 202);
    });
  });
}
