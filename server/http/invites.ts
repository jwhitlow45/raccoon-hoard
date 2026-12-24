import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { InviteByEmailBody, InvitePreviewBody, JoinCampaignBody, LIVE_INVITES_MAX, NewInviteBody, type CampaignInvite, type InvitePreview, type MadeInvite, type Role } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { addressHmac } from "../auth/addressKey.ts";
import { budgetSpent, limitIp } from "../auth/budgets.ts";
import { enforceNamed, HttpError, parseBody, requireBoundSession, requireSession } from "../auth/http.ts";
import { requireSolvedCheck, turnstileEnabled, turnstileRemoteIp } from "../auth/turnstile.ts";
import { afterCommit, withTx, type Queryable } from "../auth/tx.ts";
import { campaignState } from "../campaigns/campaigns.ts";
import { requireConfirmed } from "../campaigns/confirmed.ts";
import {
  INVITE_SITE,
  inviteIdOf,
  inviteKey,
  inviteLink,
  inviteSecret,
  inviteState,
  JOIN_CAMPAIGN,
  JOIN_IP,
  listInvites,
  liveInviteCount,
  makeInvite,
  NEW_INVITES,
  previewInvite,
  redeemInvite,
  replaceCode,
  revokeInvite,
  type FoundInvite,
  type InviteSecret,
} from "../campaigns/invites.ts";
import { requireMember } from "../campaigns/membership.ts";
import { waitingForCleanup } from "../campaigns/readerCleanups.ts";
import { lockCampaign, withScope } from "../campaigns/scope.ts";
import { INVITEE, INVITER, MAIL_BUDGETS, MAIL_CAMPAIGN_INVITES_KEY, mailInviteeKey, mailInviterKey } from "../mail/budgets.ts";
import { answerThenQueue, campaignInviteJob } from "../mail/jobs.ts";
import type { BoundAccount } from "../mail/queue.ts";
import type { AuthDeps } from "./deps.ts";

const DM_ONLY: readonly Role[] = ["dm"];

/** The actor of a route under `/api/campaigns/:id`: the account asking and the campaign its path names. */
function actorOf(accountId: string, req: FastifyRequest): { account: string; campaign: string } {
  return { account: accountId, campaign: (req.params as { id: string }).id };
}

function inviteParam(req: FastifyRequest): string {
  return (req.params as { inviteId: string }).inviteId;
}

/** A refused invite, answered once its failure rows commit, so the next request's locked read counts them. */
const REFUSED = Symbol("refused");

/**
 * The check every route that takes a campaign invite makes before it acts
 * on one (sections 5.3 and 7): the check and join routes here, and both
 * sign-up paths (server/http/signUp.ts), so each refuses, counts and logs
 * a refused invite the same way.
 */
export function campaignInviteChecks(deps: AuthDeps) {
  const { pool, config, limits } = deps;

  /**
   * Past `invite:site`'s 1,000 refused codes an hour, a code needs a
   * solved check of its own, where the server has Turnstile, and is
   * refused otherwise, while links keep working (D-261201-11). The count
   * is read without its lock, so the requests in flight can pass it.
   */
  async function siteCheck(req: FastifyRequest, secret: InviteSecret, turnstileToken: string | undefined): Promise<void> {
    if (secret.kind !== "code") return;
    const spent = await budgetSpent(limits, inviteKey.site(), INVITE_SITE);
    if (spent === null) return;
    if (!turnstileEnabled(config)) enforceNamed(spent, "invite:site", req.log);
    await requireSolvedCheck(config, deps.strict, turnstileToken, turnstileRemoteIp(req, config), req.log);
  }

  /** The address's refused invites, read under their key's lock (`429` past the free 20), then the invite. */
  async function lookUp(tx: Queryable, req: FastifyRequest, ip: string, secret: InviteSecret): Promise<FoundInvite | null> {
    enforceNamed(await limits.lockedDelay(tx, inviteKey.ip(ip)), "invite:ip", req.log);
    return previewInvite(tx, secret);
  }

  /** One failure row for the address, and one for the server for a code, in the transaction that still holds the address's lock. */
  async function refuse(tx: Queryable, req: FastifyRequest, ip: string, secret: InviteSecret): Promise<typeof REFUSED> {
    await limits.record(tx, secret.kind === "code" ? [inviteKey.ip(ip), inviteKey.site()] : [inviteKey.ip(ip)]);
    // The kind only, never the value or anything it named.
    afterCommit(tx, () => req.log.info({ kind: secret.kind }, "campaign invite refused"));
    return REFUSED;
  }

  /**
   * The check route's whole check: the site count and its Turnstile token
   * for a code, then one transaction that reads `invite:ip` under its lock
   * and looks the invite up, recording the failure when it finds none, or
   * one for another campaign than `campaignId` when that is given, before
   * any budget of that campaign is read. In the account's scope for a
   * signed-in device, so the answer carries the account's own role, else
   * in none. `410 invite_gone` once the failure rows commit.
   */
  async function preview(req: FastifyRequest, secret: InviteSecret, turnstileToken: string | undefined, opts: { accountId: string | null; campaignId?: string }): Promise<FoundInvite> {
    await siteCheck(req, secret, turnstileToken);
    const ip = limitIp(req, config);
    const run = <T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> => (opts.accountId === null ? withTx(pool, fn) : withScope(pool, { account: opts.accountId }, fn));
    const found = await run(async (tx) => {
      const invite = await lookUp(tx, req, ip, secret);
      if (!invite || (opts.campaignId !== undefined && invite.campaign.id !== opts.campaignId.toLowerCase())) return refuse(tx, req, ip, secret);
      return invite;
    });
    if (found === REFUSED) throw new HttpError(410, "invite_gone");
    return found;
  }

  return { siteCheck, lookUp, refuse, preview };
}

/**
 * Campaign invites (docs/design/m2-campaigns.md, sections 4, 5.2, 5.3,
 * 5.7, 5.8 and 7).
 *
 * A DM lists, makes, gives a new code to and revokes invites, each in one
 * campaign-scope transaction whose first step is `requireMember()`. Making
 * an invite or a code reserves the account's daily `invites:new` before
 * the campaign's lock, the lock order of section 5.8, and reads the DM's
 * role and the campaign's state again under it. On a server with email a
 * DM also sends an invite by email (section 5.4): the route reads the
 * three mail budgets and answers `202 {}` for every address, and the mail
 * job makes the invite and charges the budgets when it sends.
 *
 * Anyone can ask what an invite is before joining with it, and a
 * signed-in, confirmed account joins with it. Every invite these routes
 * refuse, for whatever reason, answers one `410 invite_gone` with one
 * failure row under `invite:ip`, and a refused code one more under
 * `invite:site` (section 5.7). `invite:ip` is read and recorded under its
 * lock in the transaction that looks the invite up, so parallel guesses
 * from one address meet the free 20 and each delay exactly. `invite:site`
 * is read with no lock before any transaction, and past its limit the
 * request's Turnstile token is verified then, so a stalled verifier holds
 * no lock and no connection (D-261201-103).
 */
export async function registerInviteRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, limits } = deps;
  const { siteCheck, lookUp, refuse, preview } = campaignInviteChecks(deps);

  await app.register(async (r) => {
    r.get("/api/campaigns/:id/invites", async (req): Promise<{ invites: CampaignInvite[] }> => {
      const session = await requireSession(sessions, req);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor, DM_ONLY);
        return { invites: await listInvites(tx, actor.campaign) };
      });
    });

    r.post("/api/campaigns/:id/invites", async (req, reply): Promise<MadeInvite> => {
      const body = parseBody(NewInviteBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const made = await withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor, DM_ONLY);
        await requireConfirmed(tx, actor.account, deps.email);
        enforceNamed(await limits.reserve(tx, inviteKey.newInvites(actor.account), NEW_INVITES.seconds, NEW_INVITES.limit), "invites:new", req.log);
        await lockCampaign(tx, actor.campaign);
        await requireMember(tx, actor, DM_ONLY);
        if ((await campaignState(tx, actor.campaign))?.archived !== false) throw new HttpError(409, "campaign_archived");
        const made = await makeInvite(tx, { campaignId: actor.campaign, accountId: actor.account, role: body.role, uses: body.uses, days: body.days });
        // `emailed`, not `byEmail`, since the log's scrubber redacts any field whose name ends in "email".
        afterCommit(tx, () =>
          req.log.info({ campaignId: actor.campaign, inviteId: made.invite.id, accountId: actor.account, role: body.role, uses: body.uses, days: body.days, emailed: false }, "campaign invite made"),
        );
        return made;
      });
      reply.code(201);
      return { invite: made.invite, link: inviteLink(config.publicOrigin, made.token), code: made.code };
    });

    // A DM invite and an email invite never have a code, and an invite
    // that ended gets none, so a new code never brings one back.
    r.post("/api/campaigns/:id/invites/:inviteId/code", async (req): Promise<{ invite: CampaignInvite; code: string }> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor, DM_ONLY);
        const inviteId = inviteIdOf(inviteParam(req));
        await requireConfirmed(tx, actor.account, deps.email);
        enforceNamed(await limits.reserve(tx, inviteKey.newInvites(actor.account), NEW_INVITES.seconds, NEW_INVITES.limit), "invites:new", req.log);
        await lockCampaign(tx, actor.campaign);
        await requireMember(tx, actor, DM_ONLY);
        const invite = await inviteState(tx, actor.campaign, inviteId);
        if (!invite) throw new HttpError(404, "not_found");
        if (invite.role === "dm" || invite.byEmail) throw new HttpError(400, "no_code");
        if ((await campaignState(tx, actor.campaign))?.archived !== false) throw new HttpError(409, "campaign_archived");
        if (!invite.live) throw new HttpError(410, "invite_gone");
        const fresh = await replaceCode(tx, actor.campaign, inviteId);
        afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, inviteId, accountId: actor.account }, "campaign invite code made"));
        return fresh;
      });
    });

    // Any DM revokes any invite of the campaign, archived or not (D-261201-17).
    r.delete("/api/campaigns/:id/invites/:inviteId", async (req, reply) => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      await withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor, DM_ONLY);
        const inviteId = inviteIdOf(inviteParam(req));
        await lockCampaign(tx, actor.campaign);
        await requireMember(tx, actor, DM_ONLY);
        if (!(await inviteState(tx, actor.campaign, inviteId))) throw new HttpError(404, "not_found");
        if (await revokeInvite(tx, actor.campaign, inviteId)) {
          afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, inviteId, accountId: actor.account }, "campaign invite revoked"));
        }
      });
      return reply.code(204).send();
    });

    // On a server with email only (section 4). Nothing here reads the
    // address but its budget, so the answer is the same `202 {}` whether
    // or not it has an account (section 5.7), and the job that makes the
    // invite and sends it runs once that answer is out. The campaign's
    // state and its cap are read here as well as under the lock in the
    // job, so a DM who could not send learns it now: neither depends on
    // the address.
    if (deps.mail) {
      const mail = deps.mail;
      r.post("/api/campaigns/:id/invites/email", async (req, reply) => {
        const body = parseBody(InviteByEmailBody, req.body);
        const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
        const actor = actorOf(session.accountId, req);
        const dm = await withScope(pool, actor, async (tx): Promise<BoundAccount> => {
          await requireMember(tx, actor, DM_ONLY);
          await requireConfirmed(tx, actor.account, deps.email);
          if ((await campaignState(tx, actor.campaign))?.archived !== false) throw new HttpError(409, "campaign_archived");
          if ((await liveInviteCount(tx, actor.campaign)) >= LIVE_INVITES_MAX) throw new HttpError(409, "too_many_invites");
          const { rows } = await tx.query<{ email: string }>("select email from users where id = $1", [actor.account]);
          if (!rows[0]) throw new HttpError(401, "no_session");
          return { id: actor.account, email: rows[0].email };
        });
        // Read here and taken at the send, the DM's own before the
        // address's before the server's. Each refusal names its budget:
        // the address's tells the DM only that it has had 3 invites from
        // this server today, which section 5.7 accepts.
        enforceNamed(await budgetSpent(limits, mailInviterKey(dm.id), INVITER), "mail:inviter", req.log);
        enforceNamed(await budgetSpent(limits, mailInviteeKey(addressHmac(deps.addressKey, body.email)), INVITEE), "mail:invitee", req.log);
        enforceNamed(await budgetSpent(limits, MAIL_CAMPAIGN_INVITES_KEY, MAIL_BUDGETS.campaignInvites), "mail:campaign-invites", req.log);
        return answerThenQueue(reply, mail, campaignInviteJob(config.publicOrigin, { campaignId: actor.campaign, account: dm, role: body.role, to: body.email, log: req.log }), 202);
      });
    }

    // What an invite is, for anyone who holds it, before joining. It
    // spends nothing, so a link checker that opens it changes nothing.
    r.post("/api/campaign-invites/check", async (req): Promise<InvitePreview> => {
      const body = parseBody(InvitePreviewBody, req.body);
      const session = await sessions.session(req);
      const found = await preview(req, inviteSecret(body), body.turnstileToken, { accountId: session?.accountId ?? null });
      return { campaign: found.campaign, role: found.role, invitedBy: found.invitedBy, expiresAt: found.expiresAt, member: found.member };
    });

    r.post("/api/campaign-invites/join", async (req): Promise<{ campaignId: string; role: Role }> => {
      const body = parseBody(JoinCampaignBody, req.body);
      const secret = inviteSecret(body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const accountId = session.accountId;
      await requireConfirmed(pool, accountId, deps.email);
      await siteCheck(req, secret, body.turnstileToken);
      const ip = limitIp(req, config);
      // A rejoin while the account's last leave is still being taken out of the campaign's lists waits for it.
      const outcome = await waitingForCleanup(deps.readerCleanups, body.campaignId.toLowerCase(), accountId, () => withScope(pool, { account: accountId }, async (tx) => {
        const found = await lookUp(tx, req, ip, secret);
        // An invite for another campaign than the one its preview showed
        // answers as gone before that campaign's join budget is read.
        if (!found || found.campaign.id !== body.campaignId.toLowerCase()) return refuse(tx, req, ip, secret);
        const campaignId = found.campaign.id;
        // The join budgets and the redemption in a savepoint, so a refusal
        // or an existing member's join takes no join slot, while the
        // failure row is still recorded under the address's lock.
        await tx.query("savepoint hoard_join");
        enforceNamed(await limits.reserve(tx, inviteKey.joinIp(ip), JOIN_IP.seconds, JOIN_IP.limit), "join:ip", req.log);
        enforceNamed(await limits.reserve(tx, inviteKey.joinCampaign(campaignId), JOIN_CAMPAIGN.seconds, JOIN_CAMPAIGN.limit), "join:campaign", req.log);
        const redeemed = await redeemInvite(tx, secret, campaignId, config.MEMBERS_PER_CAMPAIGN);
        if (!redeemed) {
          await tx.query("rollback to savepoint hoard_join");
          return refuse(tx, req, ip, secret);
        }
        if (!redeemed.joined) {
          await tx.query("rollback to savepoint hoard_join");
          return { campaignId, role: redeemed.role };
        }
        afterCommit(tx, () => req.log.info({ campaignId, accountId, role: redeemed.role, inviteId: redeemed.inviteId }, "member joined"));
        return { campaignId, role: redeemed.role };
      }));
      if (outcome === REFUSED) throw new HttpError(410, "invite_gone");
      return outcome;
    });
  });
}
