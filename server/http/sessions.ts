import type { FastifyInstance } from "fastify";
import type { SessionInfo } from "#shared/accounts.ts";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { lockForChange } from "../accounts/reauth.ts";
import { HttpError, requireBoundSession } from "../auth/http.ts";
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
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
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
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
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
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      await withTx(pool, async (tx) => {
        // A device whose own session ended meanwhile must not end the rest.
        await lockForChange(tx, session);
        await endSessions(tx, session.accountId, { allBut: session.sessionId }, "sign_out_others", req.log);
      });
      return reply.code(204).send();
    });
  });
}

/** What a `401` to a cookie that names no live session clears: the browser's cache, where a session's images stay (docs/design/m4b-images.md, section 5.1). */
export const DEAD_COOKIE_CLEAR = '"cache"';

/**
 * A `401 no_session` to a request whose cookie names no live session also
 * sends `Clear-Site-Data: "cache"`, so a device whose session ended
 * elsewhere, by **Sign out all other devices**, a password reset, a
 * removal or its expiry, clears the images it kept at its next request
 * (docs/design/m4b-images.md, section 5.1, D-261208-133). A request with
 * no cookie at all has nothing of the app's to clear, so it gets none.
 * Every route answers that refusal alike, so the hook reads the answer
 * rather than each route setting it.
 */
export function registerDeadCookieClear(app: FastifyInstance, cookieName: string): void {
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode !== 401 || req.cookies?.[cookieName] === undefined || typeof payload !== "string") return payload;
    if (errorOf(payload) === ("no_session" satisfies ApiErrorCode)) reply.header("clear-site-data", DEAD_COOKIE_CLEAR);
    return payload;
  });
}

function errorOf(payload: string): unknown {
  try {
    return (JSON.parse(payload) as { error?: unknown }).error;
  } catch {
    return undefined;
  }
}
