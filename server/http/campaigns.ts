import type { FastifyInstance } from "fastify";
import { NewCampaignBody, type Campaign, type CampaignListing, type Role } from "#shared/campaigns.ts";
import { enforceNamed, HttpError, parseBody, requireSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { createCampaign, dmCampaignCount, listCampaigns, newCampaignsKey, readMembership } from "../campaigns/campaigns.ts";
import { requireConfirmed } from "../campaigns/confirmed.ts";
import { withScope } from "../campaigns/scope.ts";
import type { AuthDeps } from "./deps.ts";

const DAY = 24 * 3_600;

/**
 * Campaigns (docs/design/m2-campaigns.md, sections 4 and 5.1): the
 * account's list, a new one and one by its ID. Every campaign route runs
 * in one `withScope()` transaction in campaign scope, whose first step
 * reads the membership, `requireMember()` or `readMembership()`, so the
 * policies and the route's own check both read it. The list and a new
 * campaign run in account scope, which reads only the account's own
 * campaigns.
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
      const actor = { account: session.accountId, campaign: (req.params as { id: string }).id };
      return withScope(pool, actor, async (tx) => {
        // The membership check and the campaign in one read, so a deletion
        // committed while the route runs answers as a missing campaign does.
        const found = await readMembership(tx, actor.campaign, actor.account);
        if (!found) throw new HttpError(404, "not_found");
        return found;
      });
    });
  });
}
