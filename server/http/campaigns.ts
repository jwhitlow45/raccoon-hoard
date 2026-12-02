import type { FastifyInstance, FastifyRequest } from "fastify";
import { DeleteCampaignBody, NewCampaignBody, RenameCampaignBody, typedNameMatches, type Campaign, type CampaignListing, type Role } from "#shared/campaigns.ts";
import { enforceNamed, HttpError, parseBody, requireSession } from "../auth/http.ts";
import type { SessionContext } from "../auth/sessions.ts";
import { afterCommit, type Queryable } from "../auth/tx.ts";
import { campaignState, createCampaign, deleteCampaign, dmCampaignCount, listCampaigns, newCampaignsKey, readCampaign, readMembership, renameCampaign, setArchived } from "../campaigns/campaigns.ts";
import { requireConfirmed } from "../campaigns/confirmed.ts";
import { lockAsMember, memberIds, membershipChanged } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import type { AuthDeps } from "./deps.ts";

const DAY = 24 * 3_600;
const DM_ONLY: readonly Role[] = ["dm"];

/** The actor of a route under `/api/campaigns/:id`: the session's account in the path's campaign. */
function actorOf(session: SessionContext, req: FastifyRequest): { account: string; campaign: string } {
  return { account: session.accountId, campaign: (req.params as { id: string }).id };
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
 * account scope, which reads only the account's own campaigns.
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
      const session = await requireSession(sessions, req);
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

    r.get("/api/campaigns/:id", async (req): Promise<{ campaign: Campaign; role: Role }> => {
      const session = await requireSession(sessions, req);
      const actor = actorOf(session, req);
      return withScope(pool, actor, async (tx) => {
        // The membership check and the campaign in one read, so a deletion
        // committed while the route runs answers as a missing campaign does.
        const found = await readMembership(tx, actor.campaign, actor.account);
        if (!found) throw new HttpError(404, "not_found");
        return found;
      });
    });

    // Each change takes the campaign's lock and reads the DM's role again
    // under it, and each logs IDs only, once it commits, never a name.
    // Only an open campaign's name changes (D-261201-17).
    r.post("/api/campaigns/:id/name", async (req): Promise<{ campaign: Campaign }> => {
      const { name } = parseBody(RenameCampaignBody, req.body);
      const session = await requireSession(sessions, req);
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
      r.post(`/api/campaigns/:id/${path}`, async (req): Promise<{ campaign: Campaign }> => {
        const session = await requireSession(sessions, req);
        const actor = actorOf(session, req);
        const campaign = await withScope(pool, actor, async (tx) => {
          await lockAsMember(tx, actor, DM_ONLY);
          const changed = await setArchived(tx, actor.campaign, archived);
          const current = await readBack(tx, actor.campaign);
          if (changed) afterCommit(tx, () => req.log.info({ campaignId: current.id, accountId: actor.account }, msg));
          return current;
        });
        return { campaign };
      });
    }

    // The name typed must be the campaign's, the one guard against a slip,
    // since there is no password and no trash (D-261201-18): the cascade
    // takes everything in the campaign at once, every member's access
    // included, so the members read under the lock are the ones
    // `membershipChanged()` names.
    r.delete("/api/campaigns/:id", async (req, reply) => {
      const { name } = parseBody(DeleteCampaignBody, req.body);
      const session = await requireSession(sessions, req);
      const actor = actorOf(session, req);
      await withScope(pool, actor, async (tx) => {
        await lockAsMember(tx, actor, DM_ONLY);
        const state = await campaignState(tx, actor.campaign);
        if (!state) throw new Error("a DM's campaign was not readable under its lock");
        if (!typedNameMatches(name, state.name)) throw new HttpError(400, "name_mismatch");
        const members = await memberIds(tx, state.id);
        await deleteCampaign(tx, state.id);
        afterCommit(tx, () => {
          req.log.info({ campaignId: state.id, accountId: actor.account }, "campaign deleted");
          membershipChanged(state.id, members);
        });
      });
      return reply.code(204).send();
    });
  });
}
