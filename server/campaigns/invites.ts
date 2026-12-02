import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { isToken, randomToken, sha256 } from "#core/server/tokens.ts";
import { EMAIL_INVITE_DAYS, INVITE_CODE_HOURS, LIVE_INVITES_MAX, type CampaignInvite, type InvitePreview, type Role } from "#shared/campaigns.ts";
import { INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH, parseInviteCode } from "#shared/inviteCode.ts";
import type { Budget } from "../auth/budgets.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { campaignState } from "./campaigns.ts";
import { isUuid, lockCampaign, setScope } from "./scope.ts";

/**
 * Campaign invites and joining (docs/design/m2-campaigns.md, sections 1,
 * 5.2, 5.3, 5.7 and 7): the link and the code, the limits that bound
 * guessing them, a DM's invites and the definer functions a non-member
 * reaches a campaign through. Only the SHA-256 of a link's token or of a
 * canonical code is stored, so each is shown once, in the answer that
 * made it (D-261201-10).
 */

/**
 * 10 characters of 5 bits each, 50 random bits, which `invite:ip` and
 * `invite:site` keep out of reach for the 24 hours a code works (Appendix
 * A). Copied from raccoon-vtt's `newDisplayCode()` in
 * server/auth/displaySessions.ts at commit d2768be0258d, renamed.
 */
export function newInviteCode(): string {
  let bits = 0n;
  for (const byte of randomBytes(7)) bits = (bits << 8n) | BigInt(byte);
  let code = "";
  for (let i = 0; i < INVITE_CODE_LENGTH; i++) code += INVITE_CODE_ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return code;
}

/** The link that carries an invite, in its fragment so it never reaches a log or a Referer (D-261201-21). */
export function inviteLink(publicOrigin: string, token: string): string {
  return `${publicOrigin}/join#invite=${token}`;
}

const HOUR = 3_600;

/** Refused codes across the server in a sliding hour, past which each code needs a solved Turnstile check, or is refused without one (D-261201-11). */
export const INVITE_SITE: Budget = { seconds: HOUR, limit: 1_000 };
/** Joins from one client address. */
export const JOIN_IP: Budget = { seconds: HOUR, limit: 30 };
/** Joins to one campaign. */
export const JOIN_CAMPAIGN: Budget = { seconds: HOUR, limit: 60 };
/** Invites and new codes one account makes in a day. */
export const NEW_INVITES: Budget = { seconds: 24 * HOUR, limit: 100 };

/**
 * The keys of section 7's invite and join limits. `ip` and `site` are
 * failure counts that only record, `ip` read through `lockedDelay()` and
 * `site` through `budgetSpent()` with no lock, and the rest are budgets
 * taken with `SlowLimits.reserve()`.
 */
export const inviteKey = {
  /** Refused invites and codes from one client address: 20 in 10 minutes free, then the growing delay of `signin:ip`. */
  ip: (ip: string) => `invite:ip:${ip}`,
  site: () => "invite:site",
  joinIp: (ip: string) => `join:ip:${ip}`,
  joinCampaign: (campaignId: string) => `join:campaign:${campaignId}`,
  newInvites: (accountId: string) => `invites:new:${accountId}`,
} as const;

/**
 * An invite as a request carries it, hashed as it is stored: a link's
 * token, or a code in its canonical form. A secret of the wrong shape has
 * no hash, and reads as an invite that does not exist, never as a
 * malformed request (section 5.7).
 */
export type InviteSecret = { kind: "link" | "code"; hash: Buffer | null };

export function inviteSecret(body: { invite?: string; code?: string }): InviteSecret {
  if (body.code !== undefined) {
    const code = parseInviteCode(body.code);
    return { kind: "code", hash: code === null ? null : sha256(code) };
  }
  const token = body.invite ?? "";
  return { kind: "link", hash: isToken(token) ? sha256(token) : null };
}

/**
 * The invite a live secret names, with its campaign, as
 * `hoard_invite_preview()` reads it past the policies. `madeBy` is the
 * account that made it, whose sign-up mail budget a sign-up from it
 * spends, and never part of an answer.
 */
export type FoundInvite = InvitePreview & { inviteId: string; maxUses: number; madeBy: string };

/**
 * The invite the secret names while it works, in a campaign that is not
 * archived, or null: one call of the definer function whatever the reason
 * for none (section 5.7). In account scope the answer carries the actor's
 * own role in that campaign. Nothing is spent.
 */
export async function previewInvite(q: Queryable, secret: InviteSecret): Promise<FoundInvite | null> {
  if (secret.hash === null) return null;
  const { rows } = await q.query<{ id: string; campaign_id: string; campaign_name: string; role: Role; invited_by: string; expires_at: Date; max_uses: number; member_role: Role | null; made_by: string }>(
    "select id, campaign_id, campaign_name, role, invited_by, expires_at, max_uses, member_role, made_by from hoard_invite_preview($1, $2)",
    [secret.hash, secret.kind === "code"],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    inviteId: row.id,
    maxUses: row.max_uses,
    madeBy: row.made_by,
    campaign: { id: row.campaign_id, name: row.campaign_name },
    role: row.role,
    invitedBy: row.invited_by,
    expiresAt: row.expires_at.toISOString(),
    member: row.member_role,
  };
}

/** The SQLSTATEs a redemption's statement can fail with, short of a bug. */
const CHECK_VIOLATION = "23514";
const FOREIGN_KEY = "23503";
const UNIQUE_VIOLATION = "23505";

/**
 * Joins the actor to `campaignId` with the invite the secret names, under
 * the campaign's lock, which `hoard_redeem_invite()` takes (section 5.8):
 * the invite's own role, never one the request names, and an existing
 * member keeps theirs and spends nothing. Null when the invite no longer
 * works for that campaign. A campaign at `cap` members answers `409
 * campaign_full` with the server's number as `max`, so the page can say
 * it, and an account deleted since its session was read answers as its
 * ended session does.
 */
export async function redeemInvite(q: Queryable, secret: InviteSecret, campaignId: string, cap: number): Promise<Redeemed | null> {
  if (secret.hash === null) return null;
  return redemption(q, "select invite_id, member_role, joined from hoard_redeem_invite($1, $2, $3, $4)", [secret.hash, secret.kind === "code", campaignId, cap], cap);
}

/** What a redemption did: the invite it used, the actor's role, and whether the actor joined or was a member already. */
export type Redeemed = { inviteId: string; role: Role; joined: boolean };

/**
 * Joins the actor, a new account in the sign-up finish's transaction, to
 * the campaign of the invite an unused, unexpired sign-up link carries,
 * by `hoard_redeem_signup_invite()`, under the campaign's lock (section
 * 5.3). Null when the link or its invite no longer works. A full campaign
 * answers `409 campaign_full` as a join does.
 */
export async function redeemSignupInvite(tx: Queryable, linkToken: string, cap: number): Promise<Redeemed | null> {
  if (!isToken(linkToken)) return null;
  return redemption(tx, "select invite_id, member_role, joined from hoard_redeem_signup_invite($1, $2)", [sha256(linkToken), cap], cap);
}

async function redemption(q: Queryable, sql: string, params: unknown[], cap: number): Promise<Redeemed | null> {
  let rows: Array<{ invite_id: string; member_role: Role; joined: boolean }>;
  try {
    ({ rows } = await q.query<{ invite_id: string; member_role: Role; joined: boolean }>(sql, params));
  } catch (err) {
    const { code, constraint } = err as { code?: unknown; constraint?: unknown };
    if (code === CHECK_VIOLATION && constraint === "campaign_full") throw new HttpError(409, "campaign_full", { extra: { max: cap } });
    if (code === FOREIGN_KEY) throw new HttpError(401, "no_session");
    throw err;
  }
  const row = rows[0];
  return row ? { inviteId: row.invite_id, role: row.member_role, joined: row.joined } : null;
}

/** The campaign invite a sign-up link carries, and the campaign it joins. */
export type SignupLinkInvite = { inviteId: string; campaign: { id: string; name: string } };

/**
 * The campaign invite an unused, unexpired sign-up link carries, while it
 * still works, with its campaign, or null, read past the policies by the
 * link's own secret (`hoard_signup_invite_preview()`). Nothing is spent,
 * so the link check and the finish's first read change nothing.
 */
export async function signupLinkInvite(q: Queryable, linkToken: string): Promise<SignupLinkInvite | null> {
  if (!isToken(linkToken)) return null;
  const { rows } = await q.query<{ invite_id: string; campaign_id: string; campaign_name: string }>("select invite_id, campaign_id, campaign_name from hoard_signup_invite_preview($1)", [sha256(linkToken)]);
  const row = rows[0];
  return row ? { inviteId: row.invite_id, campaign: { id: row.campaign_id, name: row.campaign_name } } : null;
}

/** Whether a campaign invite still works, by an ID only the server holds, for the sign-up job's check before it sends (`hoard_invite_live()`). */
export async function inviteLive(q: Queryable, inviteId: string): Promise<boolean> {
  const { rows } = await q.query<{ live: boolean }>("select hoard_invite_live($1) as live", [inviteId]);
  return rows[0]?.live === true;
}

/** What a live invite holds: unrevoked, unexpired and not used up. Whether its campaign is archived is the caller's own check. */
const LIVE = "i.revoked_at is null and i.expires_at > now() and i.uses < i.max_uses";

const INVITE_COLUMNS = `i.id, i.role, i.uses, i.max_uses, i.expires_at,
  case when i.code_expires_at > now() then i.code_expires_at end as code_expires_at,
  i.by_email, u.display_name as made_by`;
type InviteRow = { id: string; role: Role; uses: number; max_uses: number; expires_at: Date; code_expires_at: Date | null; by_email: boolean; made_by: string };

function inviteOf(row: InviteRow): CampaignInvite {
  return {
    id: row.id,
    role: row.role,
    uses: row.uses,
    maxUses: row.max_uses,
    expiresAt: row.expires_at.toISOString(),
    codeExpiresAt: row.code_expires_at?.toISOString() ?? null,
    byEmail: row.by_email,
    madeBy: row.made_by,
  };
}

/**
 * The campaign's invites that still work, newest first, with no secret.
 * In campaign scope, where only a DM reads any. An archived campaign's
 * stay listed, since a DM can still revoke them and they work again once
 * it reopens.
 */
export async function listInvites(q: Queryable, campaignId: string): Promise<CampaignInvite[]> {
  const { rows } = await q.query<InviteRow>(
    `select ${INVITE_COLUMNS} from campaign_invites i join users u on u.id = i.created_by
      where i.campaign_id = $1 and ${LIVE} order by i.created_at desc, i.id`,
    [campaignId],
  );
  return rows.map(inviteOf);
}

async function readInvite(q: Queryable, campaignId: string, inviteId: string): Promise<CampaignInvite> {
  const { rows } = await q.query<InviteRow>(`select ${INVITE_COLUMNS} from campaign_invites i join users u on u.id = i.created_by where i.id = $1 and i.campaign_id = $2`, [inviteId, campaignId]);
  // Its maker read or wrote it under the campaign's lock in this transaction.
  if (!rows[0]) throw new Error("an invite made or changed in this transaction was not readable");
  return inviteOf(rows[0]);
}

/**
 * Runs `fn` inside a savepoint, so a statement that fails, such as an
 * insert meeting a unique key, can be tried again without losing the
 * rest of the transaction.
 */
async function inSavepoint<T>(tx: Queryable, fn: () => Promise<T>): Promise<T> {
  await tx.query("savepoint hoard_invite");
  try {
    const result = await fn();
    await tx.query("release savepoint hoard_invite");
    return result;
  } catch (err) {
    await tx.query("rollback to savepoint hoard_invite");
    throw err;
  }
}

/**
 * Runs `write`, which stores secrets it makes afresh each time, and once
 * more when one meets an existing hash (section 5.2). A second meeting is
 * a fault of the random source, and fails.
 */
async function withFreshSecrets<T>(tx: Queryable, write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await inSavepoint(tx, write);
    } catch (err) {
      if (attempt >= 2 || (err as { code?: unknown }).code !== UNIQUE_VIOLATION) throw err;
    }
  }
}

/** How many of the campaign's invites still work, against the cap of 50 (D-261201-16). In campaign scope, where only a DM reads any. */
export async function liveInviteCount(q: Queryable, campaignId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>(`select count(*)::int as n from campaign_invites i where i.campaign_id = $1 and ${LIVE}`, [campaignId]);
  return rows[0]?.n ?? 0;
}

type NewInvite = { campaignId: string; accountId: string; role: Role; uses: number; days: number; withCode: boolean; byEmail: boolean };

/** Inserts an invite with a fresh link, and a code when it has one, then reads it back. The caller holds the campaign's lock and has checked the cap. */
async function insertInvite(tx: Queryable, opts: NewInvite): Promise<{ invite: CampaignInvite; token: string; code: string | null }> {
  const id = randomUUID();
  const secrets = await withFreshSecrets(tx, async () => {
    const token = randomToken();
    const code = newInviteCode();
    await tx.query(
      `insert into campaign_invites (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, by_email, max_uses, expires_at)
       values ($1, $2, $3, $4, $5, $6, case when $6::bytea is not null then now() + make_interval(hours => $7) end, $8, $9, now() + make_interval(days => $10))`,
      [id, opts.campaignId, opts.accountId, opts.role, sha256(token), opts.withCode ? sha256(code) : null, INVITE_CODE_HOURS, opts.byEmail, opts.uses, opts.days],
    );
    return { token, code: opts.withCode ? code : null };
  });
  return { invite: await readInvite(tx, opts.campaignId, id), ...secrets };
}

/**
 * Makes an invite of `role` for `uses` people and `days` days, with a
 * link and, for a Player or Viewer, a code that works for 24 hours or
 * until the invite ends (section 5.2, D-261201-7). In campaign scope as
 * the campaign's DM, under its lock, with the campaign checked open: a
 * 51st live invite answers `409 too_many_invites`. The token and the code
 * are in this answer alone.
 */
export async function makeInvite(tx: Queryable, opts: { campaignId: string; accountId: string; role: Role; uses: number; days: number }): Promise<{ invite: CampaignInvite; token: string; code: string | null }> {
  if ((await liveInviteCount(tx, opts.campaignId)) >= LIVE_INVITES_MAX) throw new HttpError(409, "too_many_invites");
  return insertInvite(tx, { ...opts, withCode: opts.role !== "dm", byEmail: false });
}

/** What an invite email names, with the link's token, which only the email carries. */
export type EmailInvite = { invite: CampaignInvite; token: string; inviter: string; campaignName: string };

/**
 * The invite a campaign invite email carries, made in the mail job's own
 * transaction, after its charge (section 5.4, D-261201-13): in campaign
 * scope as the DM who asked, under the campaign's lock, a one-use invite
 * of `role` for 7 days with no code and `by_email` set. Null before any
 * insert when the account is a DM of it no longer, the campaign is gone
 * or archived, or it holds 50 live invites, so the job sends nothing, as
 * `nothing_to_send`, where a refused insert would fail it. The address it
 * goes to is never read here, and never stored.
 */
export async function makeEmailInvite(tx: Queryable, opts: { campaignId: string; accountId: string; role: Role }): Promise<EmailInvite | null> {
  await setScope(tx, { account: opts.accountId, campaign: opts.campaignId });
  await lockCampaign(tx, opts.campaignId);
  const { rows } = await tx.query<{ role: Role | null; inviter: string | null }>("select hoard_role($1::uuid) as role, (select display_name from users where id = $2) as inviter", [opts.campaignId, opts.accountId]);
  const actor = rows[0];
  if (actor?.role !== "dm" || actor.inviter === null) return null;
  const campaign = await campaignState(tx, opts.campaignId);
  if (!campaign || campaign.archived) return null;
  if ((await liveInviteCount(tx, opts.campaignId)) >= LIVE_INVITES_MAX) return null;
  // The insert's foreign key takes `FOR KEY SHARE` on the DM's row, and the
  // queue's `exists` recheck then takes it `FOR UPDATE`. Two transactions
  // upgrading one row that way would deadlock. They never meet: the job's
  // charge holds `mail:inviter:<DM>`'s advisory lock until it commits, so
  // one DM's jobs on every app instance reach this insert one at a time.
  const { invite, token } = await insertInvite(tx, { campaignId: opts.campaignId, accountId: opts.accountId, role: opts.role, uses: 1, days: EMAIL_INVITE_DAYS, withCode: false, byEmail: true });
  return { invite, token, inviter: actor.inviter, campaignName: campaign.name };
}

/** An invite as **New code** and **Revoke** decide on it, or null when the scope reads none of that ID in the campaign. */
export async function inviteState(q: Queryable, campaignId: string, inviteId: string): Promise<{ role: Role; byEmail: boolean; live: boolean } | null> {
  const { rows } = await q.query<{ role: Role; by_email: boolean; live: boolean }>(`select i.role, i.by_email, (${LIVE}) as live from campaign_invites i where i.id = $1 and i.campaign_id = $2`, [inviteId, campaignId]);
  const row = rows[0];
  return row ? { role: row.role, byEmail: row.by_email, live: row.live } : null;
}

/**
 * **New code**: a fresh code for a live Player or Viewer invite, which
 * voids the old one at once, for 24 hours or until the invite ends
 * (section 5.2). The caller has checked, under the campaign's lock, that
 * the invite is one that can have a code and still works.
 */
export async function replaceCode(tx: Queryable, campaignId: string, inviteId: string): Promise<{ invite: CampaignInvite; code: string }> {
  const code = await withFreshSecrets(tx, async () => {
    const fresh = newInviteCode();
    await tx.query("update campaign_invites set code_hash = $3, code_expires_at = least(now() + make_interval(hours => $4), expires_at) where id = $1 and campaign_id = $2", [
      inviteId,
      campaignId,
      sha256(fresh),
      INVITE_CODE_HOURS,
    ]);
    return fresh;
  });
  return { invite: await readInvite(tx, campaignId, inviteId), code };
}

/**
 * **Revoke**: the invite stops working at once. A second revoke keeps the
 * first time. Whether this one changed anything, so only a change is
 * logged.
 */
export async function revokeInvite(tx: Queryable, campaignId: string, inviteId: string): Promise<boolean> {
  const { rowCount } = await tx.query("update campaign_invites set revoked_at = now() where id = $1 and campaign_id = $2 and revoked_at is null", [inviteId, campaignId]);
  return rowCount === 1;
}

/**
 * Deletes every invite the account made in the campaign, as its power as
 * a DM ends, in a step-down, a removal or a leave (section 5.5), since an
 * invite is a DM's power handed on and must not outlive it. The rule of
 * raccoon-vtt's `revokeGrants()` in server/auth/grants.ts at commit
 * d2768be0258d, keyed by person rather than by device. In campaign scope
 * as a DM, whom the delete policy needs, so before the actor's own role
 * changes or their row goes (Appendix A). How many.
 */
export async function deleteInvitesMadeBy(q: Queryable, campaignId: string, accountId: string): Promise<number> {
  const { rowCount } = await q.query("delete from campaign_invites where campaign_id = $1 and created_by = $2", [campaignId, accountId]);
  return rowCount ?? 0;
}

/**
 * **Remove**'s box: ends, as **Revoke** does, every invite of the campaign
 * that still works for more than one person, so a group link in a chat a
 * removed member can still read lets neither them nor a new account of
 * theirs back (D-261201-101). Invites for one person, DM and email
 * invites among them, stay, and one that ended keeps its own end. In
 * campaign scope as a DM, under the campaign's lock. How many.
 */
export async function endSharedInvites(q: Queryable, campaignId: string): Promise<number> {
  const { rowCount } = await q.query(`update campaign_invites i set revoked_at = now() where i.campaign_id = $1 and ${LIVE} and i.max_uses > 1`, [campaignId]);
  return rowCount ?? 0;
}

/**
 * Deletes invites that ended, revoked or expired, over 7 days ago, by the
 * definer function, since the hourly cleanup runs with no scope (section
 * 5.2). How many.
 */
export async function pruneCampaignInvites(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string }>("select hoard_prune_campaign_invites() as n");
  return Number(rows[0]?.n ?? 0);
}

/** An invite's ID from a path, or `404 not_found` for one that is no UUID, before any statement casts it. */
export function inviteIdOf(param: string): string {
  if (!isUuid(param)) throw new HttpError(404, "not_found");
  return param.toLowerCase();
}
