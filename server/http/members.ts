import type { FastifyInstance, FastifyRequest } from "fastify";
import { ChangeRoleBody, LeaveCampaignBody, RemoveMemberBody, type CampaignMember } from "#shared/campaigns.ts";
import { HttpError, parseBody, requireSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { changeRole, leaveCampaign, listMembers, membershipChanged, removeMember, requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import type { AuthDeps } from "./deps.ts";

/** The actor of a route under `/api/campaigns/:id`: the account asking and the campaign its path names. */
function actorOf(accountId: string, req: FastifyRequest): { account: string; campaign: string } {
  return { account: accountId, campaign: (req.params as { id: string }).id };
}

function memberParam(req: FastifyRequest): string {
  return (req.params as { accountId: string }).accountId;
}

/**
 * A campaign's members (docs/design/m2-campaigns.md, sections 4, 5.5 and
 * 8): every member, Viewers included, reads the list, DMs first, then by
 * name, with display names and roles and never an address. A DM changes
 * any member's role and removes any other member, and any member leaves,
 * the last DM handing the campaign on as they go. Each change runs in one
 * campaign-scope transaction under the campaign's lock
 * (server/campaigns/membership.ts), and once it commits logs IDs only and
 * calls `membershipChanged()` with the accounts whose access it changed.
 */
export async function registerMemberRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, sessions } = deps;

  await app.register(async (r) => {
    r.get("/api/campaigns/:id/members", async (req): Promise<{ members: CampaignMember[] }> => {
      const session = await requireSession(sessions, req);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor);
        const members = await listMembers(tx, actor.campaign, actor.account);
        // Under read committed a deletion, or a removal, can commit between the two reads, and the list then lacks the account asking.
        if (!members.some((m) => m.you)) throw new HttpError(404, "not_found");
        return { members };
      });
    });

    // The same role changes nothing and logs nothing.
    r.post("/api/campaigns/:id/members/:accountId/role", async (req): Promise<{ member: CampaignMember }> => {
      const { role } = parseBody(ChangeRoleBody, req.body);
      const session = await requireSession(sessions, req);
      const actor = actorOf(session.accountId, req);
      const member = await withScope(pool, actor, async (tx) => {
        const { member, from } = await changeRole(tx, actor, memberParam(req), role);
        if (from !== role) {
          afterCommit(tx, () => {
            req.log.info({ campaignId: actor.campaign, accountId: member.accountId, role, from, by: actor.account }, "member role changed");
            membershipChanged(actor.campaign, [member.accountId]);
          });
        }
        return member;
      });
      return { member };
    });

    r.delete("/api/campaigns/:id/members/:accountId", async (req, reply) => {
      const { endSharedInvites } = parseBody(RemoveMemberBody, req.body);
      const session = await requireSession(sessions, req);
      const actor = actorOf(session.accountId, req);
      await withScope(pool, actor, async (tx) => {
        const removed = await removeMember(tx, actor, memberParam(req), endSharedInvites);
        afterCommit(tx, () => {
          req.log.info({ campaignId: actor.campaign, accountId: removed.accountId, by: actor.account, sharedInvitesEnded: removed.sharedInvitesEnded }, "member removed");
          membershipChanged(actor.campaign, [removed.accountId]);
        });
      });
      return reply.code(204).send();
    });

    r.post("/api/campaigns/:id/leave", async (req, reply) => {
      const { handTo } = parseBody(LeaveCampaignBody, req.body);
      const session = await requireSession(sessions, req);
      const actor = actorOf(session.accountId, req);
      await withScope(pool, actor, async (tx) => {
        const { handedTo } = await leaveCampaign(tx, actor, handTo);
        afterCommit(tx, () => {
          req.log.info({ campaignId: actor.campaign, accountId: actor.account, ...(handedTo === null ? {} : { handedTo }) }, "member left");
          membershipChanged(actor.campaign, handedTo === null ? [actor.account] : [actor.account, handedTo]);
        });
      });
      return reply.code(204).send();
    });
  });
}
