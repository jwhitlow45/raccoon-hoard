import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Account } from "#shared/accounts.ts";
import { readAccount } from "../accounts/account.ts";
import { HttpError, requireSession } from "../auth/http.ts";
import { endSessions, type SessionStore } from "../auth/sessions.ts";
import { afterCommit, withTx } from "../auth/tx.ts";

/** What the account routes need. */
export type AccountDeps = { pool: pg.Pool; sessions: SessionStore };

/** Sent with every sign-out, so the browser drops what it cached and stored for the account. */
export const CLEAR_SITE_DATA = '"cache", "storage"';

/**
 * The signed-in account and sign-out (docs/design/m1-accounts.md, sections
 * 3 and 4.3). The routes open their own scope, as RaccoonVTT's route
 * modules do, so CodeQL's rate limiting check can follow them to the
 * request limiter.
 */
export async function registerAccountRoutes(app: FastifyInstance, { pool, sessions }: AccountDeps): Promise<void> {
  await app.register(async (r) => {
    r.get("/api/account", async (req, reply): Promise<{ account: Account }> => {
      const session = await requireSession(sessions, req, reply);
      const account = await readAccount(pool, session.accountId);
      // Deleting an account deletes its sessions, so this is only a deletion committed since the lookup.
      if (!account) throw new HttpError(401, "no_session");
      return { account };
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
