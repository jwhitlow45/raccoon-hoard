import type { FastifyBaseLogger, FastifyReply } from "fastify";
import { EMAIL_INVITE_DAYS, type Role } from "#shared/campaigns.ts";
import { LINK_MINUTES, mintConfirmLink, mintEmailChangeLink, mintResetLink, mintSignupLink, readLink, voidEmailChangeLinks, type ChangeRequest } from "../accounts/emailLinks.ts";
import { afterCommit, type Queryable } from "../auth/tx.ts";
import { inviteLive, makeEmailInvite } from "../campaigns/invites.ts";
import type { Config } from "../config.ts";
import { linkOf } from "../sso/identities.ts";
import type { InviteMail, NoticeKind } from "./budgets.ts";
import type { BoundAccount, MailJob, MailQueue } from "./queue.ts";
import {
  accountExistsEmail,
  addressTakenEmail,
  campaignInviteEmail,
  confirmEmail,
  emailChangedEmail,
  emailChangeEmail,
  passwordChangedEmail,
  passwordResetEmail,
  resetEmail,
  signupEmail,
  ssoLinkedEmail,
  ssoUnlinkedEmail,
  type EmailText,
  type WayBack,
} from "./texts.ts";

/**
 * The jobs the account routes queue (docs/design/m1-accounts.md, sections
 * 4.2, 4.5, 4.6 and 5), and the campaign invite email
 * (docs/design/m2-campaigns.md, section 5.4). Each one does its address-dependent work when its
 * turn comes, in the worker's transaction: it looks the address up,
 * charges what it will send, stores its link and returns the email. So a
 * route answers the same whether or not the address has an account, and a
 * budget that is spent writes nothing (server/mail/queue.ts).
 */

/**
 * Sends the answer, then queues the job once the answer is written or the
 * connection is gone, so nothing the job does runs before the answer or
 * can shape it (section 4.8). A client that hung up during the route's
 * awaits has already closed the response, whose `close` event will not
 * come again, and nobody hears this answer, so the job is queued at once.
 *
 * Only for mail whose answer must not depend on the address. A security
 * notice hides nothing, so it is queued at its change's commit instead
 * (`afterCommit()`), where no hang-up can lose it.
 */
export function answerThenQueue(reply: FastifyReply, queue: MailQueue, job: MailJob, status: number, body: unknown = {}): FastifyReply {
  if (reply.raw.destroyed) queue.enqueue(job);
  else reply.raw.once("close", () => queue.enqueue(job));
  return status === 204 ? reply.code(204).send() : reply.code(status).send(body);
}

/** What an email's words and links take from the settings. */
type MailSite = Pick<Config, "publicOrigin" | "sso" | "passwordLogin">;

/** The account that uses an address, read without a lock: the job's charge comes before any row lock (section 4.9, rule 5). */
async function accountByEmail(tx: Queryable, email: string): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>("select id from users where email = $1", [email]);
  return rows[0]?.id ?? null;
}

/**
 * A sign-up by email (section 4.2): a sign-up link to an address with no
 * account, carrying the invite when there is one, or to an address with
 * one, "you already have an account" with a reset link. The invite was
 * checked by the route, and is checked again here, since it can end while
 * the job waits, and a link that carries an ended invite could never make
 * an account. A campaign invite is checked by `hoard_invite_live()`, since
 * the app's role reads no campaign row outside a scope
 * (docs/design/m2-campaigns.md, section 5.3).
 */
export function signupJob({ publicOrigin: origin, sso }: MailSite, email: string, invite: InviteMail | null): MailJob {
  const inviteId = invite?.id ?? null;
  return {
    kind: "signup",
    ...(invite !== null ? { invite } : {}),
    async prepare(tx, charge) {
      if (invite?.campaign) {
        if (!(await inviteLive(tx, invite.id))) return null;
      } else if (inviteId !== null) {
        const { rows } = await tx.query("select 1 from signup_invites where id = $1 and revoked_at is null and expires_at > now() and uses < max_uses", [inviteId]);
        if (rows.length === 0) return null;
      }
      const accountId = await accountByEmail(tx, email);
      if (accountId !== null) {
        await charge("account_exists", email, accountId);
        const minted = await mintResetLink(tx, accountId, LINK_MINUTES.reset);
        // The account was deleted since the read, or moved to another address: nothing about it goes to this one.
        if (!minted || minted.account.email !== email) return null;
        const linked = sso !== null && (await linkOf(tx, accountId, sso.issuer)) !== null;
        return { kind: "account_exists", to: email, email: accountExistsEmail(origin, minted.token, linked ? sso.name : null), account: minted.account };
      }
      await charge("signup", email);
      const token = await mintSignupLink(tx, email, inviteId, invite?.campaign ? "campaign" : "signup");
      return { kind: "signup", to: email, email: signupEmail(origin, token) };
    },
  };
}

/** **Forgot password** (section 4.5): a reset link to an address with an account, and nothing at all to one without. */
export function resetJob(origin: string, email: string): MailJob {
  return {
    kind: "reset",
    async prepare(tx, charge) {
      const accountId = await accountByEmail(tx, email);
      if (accountId === null) return null;
      await charge("reset", email, accountId);
      const minted = await mintResetLink(tx, accountId, LINK_MINUTES.reset);
      if (!minted || minted.account.email !== email) return null;
      return { kind: "reset", to: email, email: resetEmail(origin, minted.token), account: minted.account };
    },
  };
}

/** **Send link** on the confirm banner (section 4.5), on the account's own allowance (D-261129-27). */
export function confirmJob(origin: string, account: BoundAccount): MailJob {
  return {
    kind: "confirm",
    account,
    async prepare(tx, charge) {
      await charge("confirm", account.email, account.id);
      const token = await mintConfirmLink(tx, account.id, account.email);
      return token === null ? null : { kind: "confirm", to: account.email, email: confirmEmail(origin, token), account };
    },
  };
}

/**
 * An email change request (section 4.6), once its answer is out: a link to
 * the new address, or to an address that already has an account an email
 * saying it cannot be used. The account's own allowance is charged first,
 * so a skip writes nothing, then the account's row is locked, and the job
 * sends nothing when the epoch its password check read has moved, since a
 * password, reset or address change since then voids the request. Either
 * email voids the account's older change links, so the answer to an
 * address with an account changes what a person can see exactly as the
 * answer to one without does. `account` is the account with the address it
 * had when it asked.
 */
export function emailChangeJob(origin: string, account: BoundAccount, change: ChangeRequest, to: string): MailJob {
  return {
    kind: "email_change",
    account,
    async prepare(tx, charge) {
      // Read before the charge, without a lock, so the charge is for what is sent (section 4.9, rule 5).
      const taken = (await accountByEmail(tx, to)) !== null;
      await charge(taken ? "address_taken" : "email_change", to, account.id);
      if (taken) return (await voidEmailChangeLinks(tx, change)) ? { kind: "address_taken", to, email: addressTakenEmail(origin), account } : null;
      // Null rolls the job back, the older links it voided included.
      const token = await mintEmailChangeLink(tx, change, to);
      if (token === null) return null;
      // The worker reads it back before the send, by the `link` rule of server/mail/budgets.ts.
      const linkLive = async (q: Queryable) => (await readLink(q, token, ["email_change"])) !== null;
      return { kind: "email_change", to, email: emailChangeEmail(origin, token), account, linkLive };
    },
  };
}

/** Each notice's text, by the way its reader takes the account back: **Forgot password**, or the owner's reset link where that page does nothing. */
const NOTICE_TEXTS: Record<NoticeKind, (origin: string, way: WayBack, provider: string) => EmailText> = {
  password_changed: passwordChangedEmail,
  password_reset: passwordResetEmail,
  email_changed: emailChangedEmail,
  sso_linked: ssoLinkedEmail,
  sso_unlinked: ssoUnlinkedEmail,
};

/**
 * A security notice to the account's address: a password change, a
 * completed reset, a link to the sign-in provider made or ended, or an
 * email change, which goes to the address the account left.
 */
export function noticeJob({ publicOrigin, sso, passwordLogin }: MailSite, kind: NoticeKind, account: BoundAccount): MailJob {
  const email = NOTICE_TEXTS[kind](publicOrigin, passwordLogin ? "forgot" : "owner", sso?.name ?? "the sign-in provider");
  return {
    kind,
    account,
    async prepare(_tx, charge) {
      await charge(kind, account.email, account.id);
      return { kind, to: account.email, email, account };
    },
  };
}

/**
 * A DM's campaign invite email (docs/design/m2-campaigns.md, sections 5.4
 * and 6), once the route's `202 {}` is out. The job charges the DM's,
 * the address's and the server's budgets first, then makes the invite in
 * the campaign's scope under its lock, or returns null when the DM is one
 * no longer, the campaign is archived or gone, or it holds 50 live
 * invites. Nothing here looks the address up, so the job and its email
 * are the same whether or not it has an account. `account` is the DM, with
 * the address it had when it asked, and the worker checks that it still
 * exists before the send.
 */
export function campaignInviteJob(
  origin: string,
  opts: { campaignId: string; account: BoundAccount; role: Role; to: string; log: Pick<FastifyBaseLogger, "info"> },
): MailJob {
  const { campaignId, account, role, to, log } = opts;
  return {
    kind: "campaign_invite",
    account,
    async prepare(tx, charge) {
      await charge("campaign_invite", to, account.id);
      const made = await makeEmailInvite(tx, { campaignId, accountId: account.id, role });
      if (made === null) return null;
      const { invite } = made;
      // `emailed`, not `byEmail`, since the log's scrubber redacts any field whose name ends in "email".
      afterCommit(tx, () => log.info({ campaignId, inviteId: invite.id, accountId: account.id, role, uses: invite.maxUses, days: EMAIL_INVITE_DAYS, emailed: true }, "campaign invite made"));
      return { kind: "campaign_invite", to, email: campaignInviteEmail(origin, { inviter: made.inviter, campaign: made.campaignName, role, days: EMAIL_INVITE_DAYS, token: made.token }), account };
    },
  };
}
