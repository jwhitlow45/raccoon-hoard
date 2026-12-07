import type { FastifyInstance } from "fastify";
import { AudienceBody, PAGE_SESSION_HEADER, type AudienceAnswer, type HistoryAnswer } from "#shared/pages.ts";
import { HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { changeAudience, retryIfLockedOut } from "../audiences/audiences.ts";
import { requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import type { PageDeps } from "../pages/pages.ts";
import { projectAudience, projectHistory } from "../pages/project.ts";
import type { PageWrites } from "../pages/writes.ts";
import type { AuthDeps } from "./deps.ts";
import { actorOf, pageIdOf } from "./pagePaths.ts";

/**
 * Sharing a page and its history (docs/design/m4-audiences.md, sections 4,
 * 5.2 and 5.5): the audience route, which a DM writer sends to share a page
 * with the party or chosen Players, hide it again, or undo either, and a
 * page's history for its DMs. Each first checks the session binding
 * (`409 session_changed`, D-261202-34), as every page route does. The
 * audience route takes `page:writes`, the same counter as every other page
 * write, and runs in server/audiences/. Answers come from
 * server/pages/project.ts. Logs hold IDs, audiences and a count, once the
 * transaction commits, never a title or a reader's name (Appendix E).
 */
export async function registerAudienceRoutes(app: FastifyInstance, deps: AuthDeps, opts: { writes: PageWrites; pageDeps: PageDeps }): Promise<void> {
  const { pool, sessions } = deps;
  const { writes, pageDeps } = opts;

  await app.register(async (r) => {
    r.post("/api/campaigns/:id/pages/:pageId/audience", async (req): Promise<AudienceAnswer> => {
      const input = parseBody(AudienceBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      return retryIfLockedOut(() =>
        withScope(pool, actor, async (tx) => {
          const changed = await changeAudience(tx, pageDeps, actor, pageId, { audience: input.audience, readers: input.readers ?? [] });
          if (changed) {
            afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account, item: "page", from: changed.from, to: changed.to, readers: changed.readers }, "audience changed"));
          }
          const audience = await projectAudience(tx, actor.campaign, pageId);
          if (audience === null) throw new Error("a page whose audience this transaction changed was not readable to its writer");
          return { audience };
        }),
      );
    });

    r.get("/api/campaigns/:id/pages/:pageId/history", async (req): Promise<HistoryAnswer> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      return withScope(pool, actor, async (tx) => {
        // History is for the DMs alone, who read every row it names (section 5.5), so the refusal decides on the
        // asker's role before any page is read.
        await requireMember(tx, actor, ["dm"]);
        const changes = await projectHistory(tx, actor.campaign, pageId);
        if (changes === null) throw new HttpError(404, "not_found");
        return { changes };
      });
    });
  });
}
