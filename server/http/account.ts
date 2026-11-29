import type { FastifyInstance } from "fastify";
import { DeleteAccountBody, NameBody, PasswordChangeBody, type Account } from "#shared/accounts.ts";
import { readAccount, setDisplayName } from "../accounts/account.ts";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { checkCurrentPassword, lockForChange } from "../accounts/reauth.ts";
import { HttpError, parseBody, requireSession } from "../auth/http.ts";
import { hashPassword, newPasswordProblem } from "../auth/passwords.ts";
import { endSessions } from "../auth/sessions.ts";
import { afterCommit, withTx } from "../auth/tx.ts";
import { answerThenQueue, noticeJob } from "../mail/jobs.ts";
import type { AuthDeps } from "./deps.ts";

/** Sent with every sign-out, so the browser drops what it cached and stored for the account. */
export const CLEAR_SITE_DATA = '"cache", "storage"';

/**
 * The signed-in account, its changes and sign-out (docs/design/m1-accounts.md,
 * sections 3, 4.3 and 4.6). The routes open their own scope, as
 * RaccoonVTT's route modules do, so CodeQL's rate limiting check can
 * follow them to the request limiter.
 *
 * A password change and **Delete account** need the current password
 * (`checkCurrentPassword()`), and each writes only under the account's row
 * lock, with the epoch that check read still current and this session
 * still there (`lockForChange()`), so a check made before another change
 * cannot finish after it.
 */
export async function registerAccountRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, sessions, hasher } = deps;

  await app.register(async (r) => {
    r.get("/api/account", async (req, reply): Promise<{ account: Account }> => {
      const session = await requireSession(sessions, req, reply);
      const account = await readAccount(pool, session.accountId, deps.email);
      // Deleting an account deletes its sessions, so this is only a deletion committed since the lookup.
      if (!account) throw new HttpError(401, "no_session");
      return { account };
    });

    r.post("/api/account/name", async (req, reply): Promise<{ account: Account }> => {
      const { displayName } = parseBody(NameBody, req.body);
      const session = await requireSession(sessions, req, reply);
      const account = await setDisplayName(pool, session.accountId, displayName, deps.email);
      if (!account) throw new HttpError(401, "no_session");
      req.log.info({ accountId: account.id }, "name changed");
      return { account };
    });

    r.post("/api/account/password", async (req, reply) => {
      const body = parseBody(PasswordChangeBody, req.body);
      const session = await requireSession(sessions, req, reply);
      const { epoch } = await checkCurrentPassword(deps, req, session.accountId, body.password);
      const current = await readAccount(pool, session.accountId, deps.email);
      if (!current) throw new HttpError(401, "no_session");
      const problem = newPasswordProblem(body.newPassword, { email: current.email, displayName: current.displayName });
      if (problem !== null) throw new HttpError(400, "password_rejected", { extra: { reason: problem } });
      const passwordHash = await hashPassword(hasher, body.newPassword);

      const changed = await withTx(pool, async (tx) => {
        await lockForChange(tx, session, epoch);
        // A new epoch voids every link and every check made before this one (section 4.1).
        await tx.query("update users set password_hash = $2, auth_epoch = auth_epoch + 1 where id = $1", [session.accountId, passwordHash]);
        await tx.query("delete from email_tokens where user_id = $1 and purpose in ('reset', 'email_change') and used_at is null", [session.accountId]);
        await endSessions(tx, session.accountId, { allBut: session.sessionId }, "password_change", req.log);
        const row = await sessions.rotate(tx, req, session);
        const account = await readAccount(tx, session.accountId, deps.email);
        // The row is locked by this transaction, so it is there.
        if (!account) throw new Error("a locked account was not there");
        afterCommit(tx, () => req.log.info({ accountId: session.accountId }, "password changed"));
        return { row, account };
      });
      sessions.setCookie(reply, changed.row.token);
      const { account } = changed;
      if (deps.mail) return answerThenQueue(reply, deps.mail, noticeJob(deps.config.publicOrigin, "password_changed", { id: account.id, email: account.email }), 200, { account });
      return { account };
    });

    // It can't be undone: the account's personal data goes at once, as the
    // assurance case asks, so the page warns instead of offering an undo.
    r.delete("/api/account", async (req, reply) => {
      const { password } = parseBody(DeleteAccountBody, req.body);
      const session = await requireSession(sessions, req, reply);
      const { epoch } = await checkCurrentPassword(deps, req, session.accountId, password);
      await withTx(pool, async (tx) => {
        await lockForChange(tx, session, epoch);
        await deleteAccount(tx, session.accountId, { by: "self", log: req.log });
      });
      // This process's waiting mail for the account goes now. Another
      // instance's worker finds the account gone before it sends.
      deps.mail?.dropAccount(session.accountId);
      sessions.clearCookie(reply);
      reply.header("clear-site-data", CLEAR_SITE_DATA);
      return reply.code(204).send();
    });

    // Sign out answers the same with or without a live session, as
    // RaccoonVTT's sign-outs do, so a device whose session already ended
    // elsewhere still clears its cookie and its stored data.
    r.delete("/api/session", async (req, reply) => {
      const row = await sessions.lookup(req);
      if (row) {
        await withTx(pool, async (tx) => {
          const ended = await endSessions(tx, row.accountId, { one: row.id }, "sign_out", req.log);
          if (ended.length > 0) afterCommit(tx, () => req.log.info({ accountId: row.accountId, sessionId: row.id }, "signed out"));
        });
      }
      sessions.clearCookie(reply);
      reply.header("clear-site-data", CLEAR_SITE_DATA);
      return reply.code(204).send();
    });
  });
}
