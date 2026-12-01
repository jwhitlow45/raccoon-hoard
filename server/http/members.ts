import type { FastifyInstance } from "fastify";
import type { CampaignMember } from "#shared/campaigns.ts";
import { HttpError, requireSession } from "../auth/http.ts";
import { listMembers, requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import type { AuthDeps } from "./deps.ts";

/**
 * A campaign's members (docs/design/m2-campaigns.md, sections 4 and 8):
 * every member, Viewers included, reads the list, DMs first, then by
 * name, with display names and roles and never an address.
 */
export async function registerMemberRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, sessions } = deps;

  await app.register(async (r) => {
    r.get("/api/campaigns/:id/members", async (req): Promise<{ members: CampaignMember[] }> => {
      const session = await requireSession(sessions, req);
      const actor = { account: session.accountId, campaign: (req.params as { id: string }).id };
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor);
        const members = await listMembers(tx, actor.campaign, actor.account);
        // Under read committed a deletion, or a removal, can commit between the two reads, and the list then lacks the account asking.
        if (!members.some((m) => m.you)) throw new HttpError(404, "not_found");
        return { members };
      });
    });
  });
}
