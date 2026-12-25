import type { FastifyInstance } from "fastify";
import { AUDIENCE_REQUEST_MAX_BYTES, AudienceBody, PAGE_SESSION_HEADER, type AudienceAnswer, type HistoryAnswer } from "#shared/pages.ts";
import { PARTY, WhoKnowsQuery, type KnowsEntriesAnswer, type KnowsMembersAnswer } from "#shared/whoKnows.ts";
import { HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { changeAudience, retryIfLockedOut } from "../audiences/audiences.ts";
import { requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import { SHORT_READ } from "../live/holds.ts";
import type { PageDeps } from "../pages/pages.ts";
import { projectHistory, projectItemAudience, projectKnowsMembers, projectWhoKnows } from "../pages/project.ts";
import { writerRole } from "../pages/writer.ts";
import type { PageWrites } from "../pages/writes.ts";
import type { AuthDeps } from "./deps.ts";
import { actorOf, pageIdOf } from "./pagePaths.ts";

/**
 * Sharing a page and its history (docs/design/m4-audiences.md, sections 4,
 * 5.2, 5.5 and 5.12): the audience route, which a DM writer sends to share
 * a page with the party or chosen Players, hide it again, or undo either,
 * and to reveal or hide again a secret, a real name or a field's value
 * (`item`), a page's history, its items' included, for its DMs, and **Who
 * knows what** for them. Each first checks the session binding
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
    r.post("/api/campaigns/:id/pages/:pageId/audience", { bodyLimit: AUDIENCE_REQUEST_MAX_BYTES }, async (req): Promise<AudienceAnswer> => {
      const input = parseBody(AudienceBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      // Only a writer shares, and any change may take another's access, so its page's hold narrows (section 5.9).
      await withScope(pool, actor, (tx) => writerRole(tx, actor), SHORT_READ);
      const hold = { campaigns: [actor.campaign], page: pageId, narrows: "others" as const, record: input };
      return deps.holds.run(req, actor.account, hold, () =>
        retryIfLockedOut(() =>
          withScope(pool, actor, async (tx) => {
            const item = input.item ?? { kind: "page" };
            const changed = await changeAudience(tx, pageDeps, actor, pageId, { audience: input.audience, readers: input.readers ?? [], from: input.from, item, valueAt: input.valueAt, along: input.along });
            if (changed) {
              // IDs, audiences and a count alone (Appendix E): a secret by its ID and a field by its key, never a value.
              const of = item.kind === "secret" ? { secretId: item.id } : item.kind === "field" ? { key: item.key } : {};
              afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account, item: item.kind, ...of, from: changed.from, to: changed.to, readers: changed.readers }, "audience changed"));
            }
            const audience = await projectItemAudience(tx, actor.campaign, pageId, item);
            if (audience === null) throw new Error("an item whose audience this transaction changed was not readable to its writer");
            return { audience };
          }),
        ),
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
        const history = await projectHistory(tx, actor.campaign, pageId);
        if (history === null) throw new HttpError(404, "not_found");
        return history;
      });
    });

    // Who knows what (section 5.5, D-261206-39): the campaign's Players, or what one of them or the party reads now and
    // no longer reads, 100 at a time. A read, so it takes no limit beyond every request's and logs nothing (section 9).
    r.get("/api/campaigns/:id/who-knows-what", async (req): Promise<KnowsMembersAnswer | KnowsEntriesAnswer> => {
      const query = parseBody(WhoKnowsQuery, req.query);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        // For the DMs alone, who read every page, change and member it names, so the refusal decides on the asker's
        // role before anything else is read.
        await requireMember(tx, actor, ["dm"]);
        if (query.member === undefined) return { members: await projectKnowsMembers(tx, actor.campaign) };
        const answer = await projectWhoKnows(tx, actor.campaign, query.member === PARTY ? null : query.member, query.after);
        // Made a Player or removed since the check above, so the same check says which.
        if (answer === "not_a_dm") {
          await requireMember(tx, actor, ["dm"]);
          throw new HttpError(403, "dm_only");
        }
        if (answer === "not_a_player") throw new HttpError(409, "not_a_player");
        if (answer === "no_cursor") throw new HttpError(400, "invalid_body", { extra: { field: "after" } });
        return answer;
      });
    });
  });
}
