import type { FastifyInstance, FastifyRequest } from "fastify";
import { DeleteCampaignBody, NewCampaignBody, RenameCampaignBody, typedNameMatches, type Campaign, type CampaignListing, type Role } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER, type PageCounts } from "#shared/pages.ts";
import { enforceNamed, HttpError, parseBody, requireBoundSession, requireSession } from "../auth/http.ts";
import type { SessionContext } from "../auth/sessions.ts";
import { afterCommit, type Queryable } from "../auth/tx.ts";
import { campaignState, createCampaign, dmCampaignCount, listCampaigns, newCampaignsKey, readCampaign, readMembership, renameCampaign, setArchived } from "../campaigns/campaigns.ts";
import { requireConfirmed } from "../campaigns/confirmed.ts";
import { deleteNamedCampaign } from "../campaigns/deletion.ts";
import { lockAsMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import { roleFirst } from "../live/holds.ts";
import { projectCounts, projectOnlyMePages } from "../pages/project.ts";
import type { AuthDeps } from "./deps.ts";
import { actorOf as pathActor } from "./pagePaths.ts";
import { previewOf, viewerRole, withViewer } from "./preview.ts";

const DAY = 24 * 3_600;
const DM_ONLY: readonly Role[] = ["dm"];

/** The actor of a route under `/api/campaigns/:id`: the session's account in the path's campaign. */
function actorOf(session: SessionContext, req: FastifyRequest): { account: string; campaign: string } {
  return pathActor(session.accountId, req);
}

/** How many DMs the campaign has, which every member reads in the member list. */
async function dmCount(tx: Queryable, campaignId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>("select count(*)::int as n from campaign_members where campaign_id = $1 and role = 'dm'", [campaignId]);
  return rows[0]?.n ?? 0;
}

/** The campaign as its members see it, read back in the transaction that changed it. */
async function readBack(tx: Queryable, campaignId: string): Promise<Campaign> {
  const campaign = await readCampaign(tx, campaignId);
  // The DM who just changed it is a member, so the scope reads it.
  if (!campaign) throw new Error("a campaign changed under its lock was not readable");
  return campaign;
}

/**
 * Campaigns (docs/design/m2-campaigns.md, sections 4 and 5.1): the
 * account's list, a new one, one by its ID, and a DM's rename, archive,
 * reopen and delete. Every campaign route runs in one `withScope()`
 * transaction in campaign scope, whose first step reads the membership,
 * with `readMembership()` or `lockAsMember()`, so the policies and the
 * route's own check both read it. The list and a new campaign run in
 * account scope, which reads only the account's own campaigns. A request
 * that changes anything names the session its page was opened under, so a
 * tab left open never acts as the account signed in since, here and on the
 * routes of members and invites (docs/design/m6-players.md, D-261223-619).
 */
export async function registerCampaignRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, limits } = deps;

  await app.register(async (r) => {
    r.get("/api/campaigns", async (req): Promise<{ campaigns: CampaignListing[] }> => {
      const session = await requireSession(sessions, req);
      return { campaigns: await withScope(pool, { account: session.accountId }, (tx) => listCampaigns(tx, session.accountId)) };
    });

    // The account's daily budget, taken under its key's lock, also
    // serializes its creations, so two at once cannot both pass the count
    // of the campaigns it is a DM of.
    r.post("/api/campaigns", async (req, reply) => {
      const { name } = parseBody(NewCampaignBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const accountId = session.accountId;
      await requireConfirmed(pool, accountId, deps.email);
      const campaign = await withScope(pool, { account: accountId }, async (tx) => {
        enforceNamed(await limits.reserve(tx, newCampaignsKey(accountId), DAY, config.NEW_CAMPAIGNS_PER_DAY), "campaigns:new", req.log, { max: config.NEW_CAMPAIGNS_PER_DAY });
        if ((await dmCampaignCount(tx, accountId)) >= config.CAMPAIGNS_PER_ACCOUNT) {
          throw new HttpError(409, "campaign_limit", { extra: { max: config.CAMPAIGNS_PER_ACCOUNT } });
        }
        const made = await createCampaign(tx, accountId, name);
        afterCommit(tx, () => req.log.info({ campaignId: made.id, accountId }, "campaign created"));
        return made;
      });
      return reply.code(201).send({ campaign });
    });

    // With the index's counts of the readable pages outside the trash
    // (docs/design/m3-pages.md, section 4), read under the pages policies,
    // how many DMs the campaign has, which says whether a DM's page is
    // theirs alone or every DM's (section 5.1, D-261202-22), and how many
    // only-me pages the account owns here, which Leave's words name
    // (section 5.11). A DM's preview reads it as the Player or the party
    // (docs/design/m4-audiences.md, section 5.4): the counts under the
    // policies for that viewer, the viewer's role, and no only-me pages,
    // which a preview never reads (D-261206-36).
    r.get("/api/campaigns/:id", async (req): Promise<{ campaign: Campaign; role: Role; pageCounts: PageCounts; dmCount: number; onlyMePages: number }> => {
      const session = await requireSession(sessions, req);
      const actor = actorOf(session, req);
      const previewing = previewOf(req) !== null;
      return withViewer(pool, actor, req, async (tx) => {
        // The membership check and the campaign in one read, so a deletion
        // committed while the route runs answers as a missing campaign does.
        const found = await readMembership(tx, actor.campaign, actor.account);
        if (!found) throw new HttpError(404, "not_found");
        const role = previewing ? await viewerRole(tx, actor) : found.role;
        return {
          campaign: found.campaign,
          role,
          pageCounts: await projectCounts(tx, actor.campaign),
          dmCount: await dmCount(tx, actor.campaign),
          onlyMePages: previewing ? 0 : await projectOnlyMePages(tx, actor.campaign, actor.account),
        };
      });
    });

    // Each change takes the campaign's lock and reads the DM's role again
    // under it, and each logs IDs only, once it commits, never a name.
    // Only an open campaign's name changes (D-261201-17).
    r.post("/api/campaigns/:id/name", async (req): Promise<{ campaign: Campaign }> => {
      const { name } = parseBody(RenameCampaignBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session, req);
      const campaign = await withScope(pool, actor, async (tx) => {
        await lockAsMember(tx, actor, DM_ONLY);
        const state = await campaignState(tx, actor.campaign);
        if (!state) throw new Error("a DM's campaign was not readable under its lock");
        if (state.archived) throw new HttpError(409, "campaign_archived");
        await renameCampaign(tx, state.id, name);
        afterCommit(tx, () => req.log.info({ campaignId: state.id, accountId: actor.account }, "campaign renamed"));
        return readBack(tx, state.id);
      });
      return { campaign };
    });

    for (const [path, archived, msg] of [
      ["archive", true, "campaign archived"],
      ["reopen", false, "campaign reopened"],
    ] as const) {
      // Archiving an archived campaign, or reopening an open one, answers the campaign as it is and logs nothing.
      // The campaign's hold reads every socket's role again, and turns every writer read-only, or back to edit
      // (docs/design/m5-coediting.md, section 5.9). A reopen widens access, so its hold may expire.
      r.post(`/api/campaigns/:id/${path}`, async (req): Promise<{ campaign: Campaign }> => {
        const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
        const actor = actorOf(session, req);
        await roleFirst(pool, actor, DM_ONLY);
        const hold = { campaigns: [actor.campaign], narrows: archived ? ("others" as const) : null, record: null };
        const campaign = await deps.holds.run(req, actor.account, hold, () =>
          withScope(pool, actor, async (tx) => {
            await lockAsMember(tx, actor, DM_ONLY);
            const changed = await setArchived(tx, actor.campaign, archived);
            const current = await readBack(tx, actor.campaign);
            if (changed) afterCommit(tx, () => req.log.info({ campaignId: current.id, accountId: actor.account }, msg));
            return current;
          }),
        );
        return { campaign };
      });
    }

    // The name typed must be the campaign's, the one guard against a slip,
    // since there is no password and no trash (D-261201-18): the cascade
    // takes everything in the campaign at once, every member's access
    // included. The admin command deletes through the same function.
    r.delete("/api/campaigns/:id", async (req, reply) => {
      const { name } = parseBody(DeleteCampaignBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session, req);
      // The campaign's hold closes every socket in it `4001` once the campaign is gone (section 5.9).
      await roleFirst(pool, actor, DM_ONLY);
      await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], narrows: "others", record: { name } }, () =>
        withScope(pool, actor, async (tx) => {
          await lockAsMember(tx, actor, DM_ONLY);
          const outcome = await deleteNamedCampaign(
            tx,
            actor.campaign,
            (stored) => typedNameMatches(name, stored),
            (campaignId) => req.log.info({ campaignId, accountId: actor.account }, "campaign deleted"),
          );
          if (outcome === "name_mismatch") throw new HttpError(400, "name_mismatch");
          if (outcome === "gone") throw new Error("a DM's campaign was not readable under its lock");
        }),
      );
      // Its image folder, which the deletion queued, goes to the image trash (docs/design/m4b-images.md, section 5.10).
      deps.imageCleanup.moveAfter([actor.campaign]);
      return reply.code(204).send();
    });
  });
}
