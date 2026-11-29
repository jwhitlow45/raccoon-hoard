import { randomUUID } from "node:crypto";
import { isToken, randomToken, sha256 } from "#core/server/tokens.ts";
import type { Queryable } from "../auth/tx.ts";

/**
 * Sign-up invites (docs/design/m1-accounts.md, sections 1, 4.2 and 4.7): an
 * invite the owner makes with the admin command, which lets its holder make
 * an account whatever the sign-up mode. Only the token's hash is stored, so
 * the link is shown once, when it is made.
 */

export const INVITE_USES = { default: 1, min: 1, max: 50 } as const;
export const INVITE_DAYS = { default: 7, min: 1, max: 30 } as const;
/** The owner's own label for an invite, in code points. */
export const INVITE_NOTE_MAX = 100;

/** How long an invite that ended stays, for the hourly cleanup. */
const ENDED_KEPT_DAYS = 7;

export type Invite = { id: string; note: string | null; maxUses: number; uses: number; createdAt: Date; expiresAt: Date };

/** The link that carries an invite, in its fragment so it never reaches a log or a Referer (section 4.1). */
export function inviteLink(publicOrigin: string, token: string): string {
  return `${publicOrigin}/signup#invite=${token}`;
}

/** Makes an invite and hands back its token, which nothing stores. */
export async function mintInvite(q: Queryable, opts: { uses: number; days: number; note: string | null }): Promise<{ invite: Invite; token: string }> {
  const token = randomToken();
  const { rows } = await q.query<InviteRow>(
    `insert into signup_invites (id, token_hash, note, max_uses, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(days => $5))
     returning ${INVITE_COLUMNS}`,
    [randomUUID(), sha256(token), opts.note, opts.uses, opts.days],
  );
  return { invite: inviteOf(rows[0]!), token };
}

/** Invites that still work: not revoked, not expired and not used up, oldest first. */
export async function liveInvites(q: Queryable): Promise<Invite[]> {
  const { rows } = await q.query<InviteRow>(
    `select ${INVITE_COLUMNS} from signup_invites
     where revoked_at is null and expires_at > now() and uses < max_uses
     order by created_at, id`,
  );
  return rows.map(inviteOf);
}

/**
 * The invite a link's token names, while it still works: not revoked, not
 * expired and not used up, or null. A token of the wrong shape names no
 * invite and never reaches the query, so it answers as an unknown one
 * does (section 4.1). Nothing is spent.
 */
export async function liveInviteByToken(q: Queryable, token: string): Promise<{ id: string; maxUses: number } | null> {
  if (!isToken(token)) return null;
  const { rows } = await q.query<{ id: string; max_uses: number }>(
    "select id, max_uses from signup_invites where token_hash = $1 and revoked_at is null and expires_at > now() and uses < max_uses",
    [sha256(token)],
  );
  const row = rows[0];
  return row ? { id: row.id, maxUses: row.max_uses } : null;
}

/**
 * Spends one use of an invite, only while it still works, in the
 * transaction that makes the account. The row's lock makes two sign-ups at
 * its last use take turns, and the second then finds it used up, so an
 * invite never makes more accounts than its uses. False when it no longer
 * works.
 */
export async function spendInviteUse(tx: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    "update signup_invites set uses = uses + 1 where id = $1 and revoked_at is null and expires_at > now() and uses < max_uses",
    [id],
  );
  return rowCount === 1;
}

/** Stops an invite at once. False when no invite has the ID. Revoking one twice keeps its first time. */
export async function revokeInvite(q: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await q.query("update signup_invites set revoked_at = coalesce(revoked_at, now()) where id = $1", [id]);
  return rowCount === 1;
}

/**
 * Deletes invites that ended, by revoking, expiring or, since no row says
 * when its last use was, expiring after it was used up, over 7 days ago.
 * Sign-up links that carry one go with it (on delete cascade), and they
 * could no longer make an account anyway.
 */
export async function pruneInvites(q: Queryable): Promise<number> {
  const { rowCount } = await q.query(
    "delete from signup_invites where least(coalesce(revoked_at, 'infinity'), expires_at) < now() - make_interval(days => $1)",
    [ENDED_KEPT_DAYS],
  );
  return rowCount ?? 0;
}

const INVITE_COLUMNS = "id, note, max_uses, uses, created_at, expires_at";
type InviteRow = { id: string; note: string | null; max_uses: number; uses: number; created_at: Date; expires_at: Date };

function inviteOf(row: InviteRow): Invite {
  return { id: row.id, note: row.note, maxUses: row.max_uses, uses: row.uses, createdAt: row.created_at, expiresAt: row.expires_at };
}
