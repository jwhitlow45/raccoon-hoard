import type { FastifyInstance } from "fastify";
import { InviteCheckBody, InviteSignUpBody, type Account } from "#shared/accounts.ts";
import { createAccount, emailInUse, readAccount } from "../accounts/account.ts";
import { liveInviteByToken, spendInviteUse } from "../accounts/invites.ts";
import { budgetSpent, limitIp, limitKey, REDEEM_IP } from "../auth/budgets.ts";
import { enforce, HttpError, parseBody } from "../auth/http.ts";
import { hashPassword, newPasswordProblem } from "../auth/passwords.ts";
import { withTx } from "../auth/tx.ts";
import type { AuthDeps } from "./deps.ts";

/**
 * Sign-up from a sign-up invite (docs/design/m1-accounts.md, sections 3
 * and 4.2). On a server without email the invite, the address, the name
 * and the password come in one form and the account is made at once,
 * signed in, with its address never confirmed. A server with email makes
 * accounts from an emailed link instead, so this route exists only on a
 * server without.
 *
 * Such a server cannot hide which addresses have accounts, since it has no
 * other way to say one is taken, so it is never open (the assurance
 * case's Security decisions, item 3). Reaching the answer takes an invite,
 * and each `email_taken` counts as a failure from the client's address.
 */
export async function registerSignUpRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits } = deps;

  await app.register(async (r) => {
    // Whether a link's invite still works, before the page asks for
    // anything. It spends nothing, so a mail scanner that opens the link
    // changes nothing.
    r.post("/api/sign-up-invites/check", async (req, reply) => {
      const { invite } = parseBody(InviteCheckBody, req.body);
      if (!(await liveInviteByToken(pool, invite))) throw new HttpError(410, "invite_gone");
      return reply.code(204).send();
    });

    if (deps.email) return;

    r.post("/api/sign-up/invite", async (req, reply): Promise<{ account: Account }> => {
      const body = parseBody(InviteSignUpBody, req.body);
      const invite = await liveInviteByToken(pool, body.invite);
      if (!invite) throw new HttpError(410, "invite_gone");
      const ip = limitIp(req, config);
      enforce(await budgetSpent(limits, limitKey.redeemIp(ip), REDEEM_IP));
      enforce(await limits.growingDelay(limitKey.signinIp(ip)));
      const problem = newPasswordProblem(body.password, { email: body.email, displayName: body.displayName });
      if (problem !== null) throw new HttpError(400, "password_rejected", { extra: { reason: problem } });
      if (await emailInUse(pool, body.email)) await emailTaken(ip);

      const passwordHash = await hashPassword(hasher, body.password);
      let made;
      try {
        made = await withTx(pool, async (tx) => {
          enforce(await limits.reserve(tx, limitKey.redeemIp(ip), REDEEM_IP.seconds, REDEEM_IP.limit));
          if (!(await spendInviteUse(tx, invite.id))) throw new HttpError(410, "invite_gone");
          const id = await createAccount(tx, { email: body.email, displayName: body.displayName, passwordHash });
          const session = await sessions.startSession(tx, req, id);
          const account = await readAccount(tx, id);
          // Both were written in this transaction, under its own locks.
          if (!session || !account) throw new Error("a new account was not there in its own transaction");
          return { session, account };
        });
      } catch (err) {
        // Two tabs racing to one address: the second meets the unique key.
        if (err instanceof HttpError && err.code === "email_taken") await emailTaken(ip);
        throw err;
      }
      sessions.setCookie(reply, made.session.token);
      req.log.info({ accountId: made.account.id, inviteId: invite.id }, "account created");
      req.log.info({ accountId: made.account.id, sessionId: made.session.id }, "signed in");
      reply.code(201);
      return { account: made.account };
    });
  });

  /** An address with an account, counted as a failure from the client's address, so probing for accounts slows after 20. */
  async function emailTaken(ip: string): Promise<never> {
    await limits.record(pool, [limitKey.signinIp(ip)]);
    throw new HttpError(409, "email_taken");
  }
}
