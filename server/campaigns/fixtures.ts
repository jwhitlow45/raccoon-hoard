import { randomUUID } from "node:crypto";
import type pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import type { Role } from "#shared/campaigns.ts";
import { newInviteCode } from "./invites.ts";

/**
 * Campaigns, members and invites made as the owner, for the integration
 * and browser tests, past the policies and with any state a test needs,
 * such as an invite that expired or one sent by email. Only tests import
 * this file.
 */

/** A campaign with its members in their roles, the first of them its maker. */
export async function seedCampaign(owner: pg.Pool, members: ReadonlyArray<readonly [string, Role]>, opts: { name?: string; archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, opts.name ?? `Campaign ${id.slice(0, 8)}`, members[0]?.[0] ?? null, opts.archived ?? false]);
  for (const [account, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, account, role]);
  return id;
}

export type SeededInvite = { id: string; token: string; code: string | null };

/**
 * An invite of the campaign, with its link token and code in plain form.
 * By default a Player invite for 6 people for 7 days, with a code for 24
 * hours. `ended` makes it revoked, expired or used up, and `codeEnded`
 * gives it a code that expired.
 */
export async function seedInvite(
  owner: pg.Pool,
  campaignId: string,
  createdBy: string,
  opts: { role?: Role; maxUses?: number; uses?: number; byEmail?: boolean; code?: boolean; ended?: "revoked" | "expired" | "used"; codeEnded?: boolean } = {},
): Promise<SeededInvite> {
  const role = opts.role ?? "player";
  const maxUses = opts.maxUses ?? (role === "dm" || opts.byEmail ? 1 : 6);
  const withCode = opts.code ?? (role !== "dm" && !opts.byEmail);
  const id = randomUUID();
  const token = randomToken();
  const code = withCode ? newInviteCode() : null;
  const uses = opts.ended === "used" ? maxUses : (opts.uses ?? 0);
  await owner.query(
    `insert into campaign_invites (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, by_email, max_uses, uses, expires_at, revoked_at)
     values ($1, $2, $3, $4, $5, $6, case when $6::bytea is null then null when $7 then now() - interval '1 minute' else now() + interval '24 hours' end,
             $8, $9, $10, case when $11 then now() - interval '1 minute' else now() + interval '7 days' end, case when $12 then now() end)`,
    [id, campaignId, createdBy, role, sha256(token), code === null ? null : sha256(code), opts.codeEnded ?? false, opts.byEmail ?? false, maxUses, uses, opts.ended === "expired", opts.ended === "revoked"],
  );
  return { id, token, code };
}
