import type { FastifyInstance, FastifyRequest } from "fastify";
import { ChangeRoleBody, LeaveCampaignBody, RemoveMemberBody, type CampaignMember, type MembersAnswer, type Role } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { HttpError, parseBody, requireBoundSession, requireSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { changeRole, freeSeat, heldSeats, leaveCampaign, listMembers, membershipChanged, removeMember, requireMember } from "../campaigns/membership.ts";
import { waitingForCleanup } from "../campaigns/readerCleanups.ts";
import { isUuid, withScope } from "../campaigns/scope.ts";
import { roleFirst } from "../live/holds.ts";
import type { AuthDeps } from "./deps.ts";

/** The actor of a route under `/api/campaigns/:id`: the account asking and the campaign its path names. */
function actorOf(accountId: string, req: FastifyRequest): { account: string; campaign: string } {
  return { account: accountId, campaign: (req.params as { id: string }).id };
}

function memberParam(req: FastifyRequest): string {
  return (req.params as { accountId: string }).accountId;
}

const DM_ONLY: readonly Role[] = ["dm"];

/**
 * A campaign's members (docs/design/m2-campaigns.md, sections 4, 5.5 and
 * 8): every member, Viewers included, reads the list, DMs first, then by
 * name, with display names and roles and never an address. A DM changes
 * any member's role and removes any other member, and any member leaves,
 * the last DM handing the campaign on as they go. Each change runs in one
 * campaign-scope transaction under the campaign's lock
 * (server/campaigns/membership.ts), and once it commits logs IDs only and
 * calls `membershipChanged()` with the accounts whose access it changed.
 *
 * Each change holds the campaign on its executor
 * (docs/design/m5-coediting.md, section 5.9), after its session's binding
 * and a short read of the caller's role, so a refused caller takes no
 * hold. Its recheck closes a departed account's sockets `4001` and keeps
 * a changed role on the seat before anything else of the campaign runs.
 * A DM also reads the seats that members who left or were removed still
 * hold, and frees one at once (docs/design/m3-pages.md, section 5.11,
 * D-261202-30), and a leaver's box frees their own.
 */
export async function registerMemberRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, sessions } = deps;

  await app.register(async (r) => {
    // The held seats come from hoard_held_seats(), which answers a DM alone, so anyone else gets an empty list.
    r.get("/api/campaigns/:id/members", async (req): Promise<MembersAnswer> => {
      const session = await requireSession(sessions, req);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor);
        const members = await listMembers(tx, actor.campaign, actor.account);
        // Under read committed a deletion, or a removal, can commit between the two reads, and the list then lacks the account asking.
        if (!members.some((m) => m.you)) throw new HttpError(404, "not_found");
        return { members, heldSeats: await heldSeats(tx) };
      });
    });

    // Free this seat now: 204 whatever happened, for a stale, freed or made-up departure too, so a DM learns nothing
    // of whether any page existed. The function takes the campaign's lock and checks the DM again under it.
    r.delete("/api/campaigns/:id/held-seats/:departureId", async (req, reply) => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const departureId = (req.params as { departureId: string }).departureId;
      await roleFirst(pool, actor, DM_ONLY);
      await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], narrows: "others", record: null }, () =>
        withScope(pool, actor, async (tx) => {
          await requireMember(tx, actor, DM_ONLY);
          if (!isUuid(departureId)) return;
          const freed = await freeSeat(tx, departureId.toLowerCase());
          if (freed !== null) {
            afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, accountId: actor.account, freedAccountId: freed, departureId: departureId.toLowerCase() }, "seat freed"));
          }
        }),
      );
      return reply.code(204).send();
    });

    // The same role changes nothing and logs nothing.
    r.post("/api/campaigns/:id/members/:accountId/role", async (req): Promise<{ member: CampaignMember }> => {
      const { role } = parseBody(ChangeRoleBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      // A Player again while their last leave is still being taken out of the campaign's lists waits for it.
      const cleanups = deps.readerCleanups;
      await roleFirst(pool, actor, DM_ONLY);
      const member = await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], narrows: "others", record: { role } }, () =>
        waitingForCleanup(cleanups, actor.campaign, memberParam(req).toLowerCase(), () =>
          withScope(pool, actor, async (tx) => {
            const { member, from } = await changeRole(tx, actor, memberParam(req), role);
            if (from !== role) {
              afterCommit(tx, () => {
                req.log.info({ campaignId: actor.campaign, accountId: member.accountId, role, from, by: actor.account }, "member role changed");
                membershipChanged(actor.campaign, [member.accountId]);
                if (from === "player") cleanups.after(actor.campaign, [member.accountId]);
              });
            }
            return member;
          }),
        ),
      );
      return { member };
    });

    r.delete("/api/campaigns/:id/members/:accountId", async (req, reply) => {
      const { endSharedInvites } = parseBody(RemoveMemberBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      await roleFirst(pool, actor, DM_ONLY);
      await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], narrows: "others", record: { endSharedInvites } }, () =>
        withScope(pool, actor, async (tx) => {
          const removed = await removeMember(tx, actor, memberParam(req), endSharedInvites);
          afterCommit(tx, () => {
            req.log.info({ campaignId: actor.campaign, accountId: removed.accountId, by: actor.account, sharedInvitesEnded: removed.sharedInvitesEnded }, "member removed");
            membershipChanged(actor.campaign, [removed.accountId]);
            deps.readerCleanups.after(actor.campaign, [removed.accountId]);
          });
        }),
      );
      return reply.code(204).send();
    });

    r.post("/api/campaigns/:id/leave", async (req, reply) => {
      const { handTo, deletePrivatePages } = parseBody(LeaveCampaignBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      await roleFirst(pool, actor);
      await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], narrows: "own", record: { handTo, deletePrivatePages } }, () =>
        withScope(pool, actor, async (tx) => {
          const { handedTo, freed } = await leaveCampaign(tx, actor, handTo, deletePrivatePages === true);
          afterCommit(tx, () => {
            req.log.info({ campaignId: actor.campaign, accountId: actor.account, ...(handedTo === null ? {} : { handedTo }), ...(freed === null ? {} : { seatFreed: true }) }, "member left");
            if (freed !== null) req.log.info({ campaignId: actor.campaign, accountId: actor.account, freedAccountId: actor.account, departureId: freed }, "seat freed");
            membershipChanged(actor.campaign, handedTo === null ? [actor.account] : [actor.account, handedTo]);
            deps.readerCleanups.after(actor.campaign, handedTo === null ? [actor.account] : [actor.account, handedTo]);
          });
        }),
      );
      return reply.code(204).send();
    });
  });
}
