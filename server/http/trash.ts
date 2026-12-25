import type { FastifyInstance } from "fastify";
import { PAGE_SESSION_HEADER, type Page, type TrashRow } from "#shared/pages.ts";
import { requireBoundSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import { SHORT_READ } from "../live/holds.ts";
import { projectPage, projectTrash } from "../pages/project.ts";
import { deleteForGood, restorePage, trashPage } from "../pages/trash.ts";
import { writerRole } from "../pages/writer.ts";
import type { PageWrites } from "../pages/writes.ts";
import type { AuthDeps } from "./deps.ts";
import { actorOf, pageIdOf } from "./pagePaths.ts";

/**
 * The trash's routes (docs/design/m3-pages.md, sections 4 and 5.10):
 * **Delete page**, **Restore**, the trash's list and **Delete now**. Each
 * first checks the session binding (`409 session_changed`, D-261202-34),
 * as every page route does, the trash's own two included, since they carry
 * page titles. The three that write take `page:writes`, the same counter
 * as the other page writes. Logs hold IDs only, once the transaction
 * commits (Appendix J).
 *
 * Each write holds its page on the campaign's executor
 * (docs/design/m5-coediting.md, section 5.9), after its session's binding
 * and a short read of the caller's role: a trash and a **Delete now** take
 * the page from its readers, a Player's from the Player alone and a DM's
 * from others, and a restore gives its writers edit mode back.
 */
export async function registerTrashRoutes(app: FastifyInstance, deps: AuthDeps, opts: { writes: PageWrites }): Promise<void> {
  const { pool, sessions } = deps;
  const { writes } = opts;

  await app.register(async (r) => {
    r.delete("/api/campaigns/:id/pages/:pageId", async (req, reply) => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      const role = await withScope(pool, actor, (tx) => writerRole(tx, actor), SHORT_READ);
      await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], page: pageId, narrows: role === "dm" ? "others" : "own", record: null }, () =>
        withScope(pool, actor, async (tx) => {
          if (await trashPage(tx, actor, pageId)) afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account }, "page trashed"));
        }),
      );
      return reply.code(204).send();
    });

    r.post("/api/campaigns/:id/pages/:pageId/restore", async (req): Promise<{ page: Page }> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      await withScope(pool, actor, (tx) => writerRole(tx, actor), SHORT_READ);
      return deps.holds.run(req, actor.account, { campaigns: [actor.campaign], page: pageId, narrows: null, record: null }, () =>
        withScope(pool, actor, async (tx) => {
          if (await restorePage(tx, actor, pageId)) afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account }, "page restored"));
          const page = await projectPage(tx, actor.campaign, pageId);
          if (!page) throw new Error("a page restored in this transaction was not readable to its writer");
          return { page };
        }),
      );
    });

    r.get("/api/campaigns/:id/trash", async (req): Promise<{ pages: TrashRow[] }> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor);
        return { pages: await projectTrash(tx, actor.campaign) };
      });
    });

    r.delete("/api/campaigns/:id/trash/:pageId", async (req, reply) => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      const role = await withScope(pool, actor, (tx) => writerRole(tx, actor), SHORT_READ);
      await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], page: pageId, narrows: role === "dm" ? "others" : "own", record: null }, () =>
        withScope(pool, actor, async (tx) => {
          await deleteForGood(tx, actor, pageId);
          afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account }, "page deleted"));
        }),
      );
      return reply.code(204).send();
    });
  });
}
