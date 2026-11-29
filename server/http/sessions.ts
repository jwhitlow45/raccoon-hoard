import type { FastifyInstance } from "fastify";
import type { SessionInfo } from "#shared/accounts.ts";
import { lockForChange } from "../accounts/reauth.ts";
import { HttpError, requireSession } from "../auth/http.ts";
import { endSessions } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import type { AuthDeps } from "./deps.ts";

/**
 * **Signed-in devices** and **Sign out all other devices**
 * (docs/design/m1-accounts.md, sections 3, 4.3 and 4.4, D-261129-17). A
 * session's ID is shown only to its own account, and any ID that is not
 * one of the caller's other sessions, another account's included, answers
 * exactly as a missing one does.
 */
export async function registerSessionRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, sessions } = deps;

  await app.register(async (r) => {
    r.get("/api/sessions", async (req, reply): Promise<{ sessions: SessionInfo[] }> => {
      const session = await requireSession(sessions, req, reply);
      const { rows } = await pool.query<{ id: string; device_label: string; created_at: Date; last_seen_at: Date }>(
        `select id, device_label, created_at, last_seen_at from auth_sessions
         where user_id = $1 and expires_at > now()
         order by last_seen_at desc, created_at desc, id`,
        [session.accountId],
      );
      return {
        sessions: rows.map((row) => ({
          id: row.id,
          device: row.device_label,
          createdAt: row.created_at.toISOString(),
          lastUsedAt: row.last_seen_at.toISOString(),
          current: row.id === session.sessionId,
        })),
      };
    });

    // This device signs itself out with DELETE /api/session, which also
    // clears its cookie and stored data, so its own ID here is not one of
    // the sessions this route ends.
    r.delete("/api/sessions/:id", async (req, reply) => {
      const session = await requireSession(sessions, req, reply);
      const raw = (req.params as { id?: unknown }).id;
      const id = typeof raw === "string" ? raw.toLowerCase() : "";
      if (id === session.sessionId) throw new HttpError(404, "not_found");
      await withTx(pool, async (tx) => {
        await lockForChange(tx, session);
        const ended = await endSessions(tx, session.accountId, { one: id }, "revoked", req.log);
        // Thrown inside, so a miss rolls back and logs no ending of nothing.
        if (ended.length === 0) throw new HttpError(404, "not_found");
      });
      return reply.code(204).send();
    });

    r.post("/api/sessions/sign-out-others", async (req, reply) => {
      const session = await requireSession(sessions, req, reply);
      await withTx(pool, async (tx) => {
        // A device whose own session ended meanwhile must not end the rest.
        await lockForChange(tx, session);
        await endSessions(tx, session.accountId, { allBut: session.sessionId }, "sign_out_others", req.log);
      });
      return reply.code(204).send();
    });
  });
}
