/**
 * What each queued email is, which lane it waits in, which budgets its send
 * is charged to and which rule the worker checks right before the send
 * (docs/design/m1-accounts.md, sections 5 and 6).
 *
 * Kept as data in one place so that no caller picks its own lane or
 * budget: a route says what it queues, and the queue does the rest.
 */

/** The security notices, which go to an account's own address after a change it should know of. The one list of them, which every check and test reads. */
export const NOTICE_KINDS = ["password_changed", "password_reset", "email_changed", "sso_linked", "sso_unlinked"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export type MailKind = "signup" | "account_exists" | "reset" | "confirm" | "email_change" | "address_taken" | "campaign_invite" | NoticeKind;

/** Whether an email is a security notice. */
export function isNotice(kind: MailKind): kind is NoticeKind {
  return (NOTICE_KINDS as readonly MailKind[]).includes(kind);
}

/**
 * Anonymous mail comes from a request without a session: a sign-up without
 * an invite, and Forgot password. Protected mail is everything a stranger
 * cannot cause at will: security notices, a member's own links, mail for
 * a sign-up that carries an invite and a DM's campaign invite emails.
 * Each lane has room of its own, and the protected one goes first.
 */
export type Lane = "anonymous" | "protected";

/** How many emails wait in each lane. One more past it is dropped. */
export const LANE_SIZE = 100;

/**
 * How many of the protected lane's places mail an invite causes may hold
 * (D-261129-39, D-261201-98): sign-up mail from an owner's sign-up invite
 * or a campaign invite, and campaign invite emails. Anyone who holds an
 * invite can ask for sign-up mail, so a leaked invite could otherwise
 * fill the lane, and the other half always keeps room for security
 * notices and a member's own links.
 */
export const INVITED_PLACES = LANE_SIZE / 2;

/**
 * How many of those invited places mail a campaign causes may hold
 * (docs/design/m2-campaigns.md, section 6, D-261201-15, D-261201-98,
 * D-261201-113): sign-up mail from a campaign invite and campaign invite
 * emails together. Any DM can cause it, so the owner's own sign-up
 * invites keep the other 25, and the lane's other half stays for members'
 * own links and the notices. Which jobs count is `causedByCampaign()` in
 * server/mail/queue.ts.
 */
export const CAMPAIGN_INVITE_PLACES = 25;

/**
 * How many of the protected lane's places only security notices may take
 * (D-261129-44). A member can cause the lane's other mail at will, their
 * own links and an email change's, and a few accounts doing so while the
 * relay stalls must not leave a notice no room.
 */
export const NOTICE_PLACES = 25;

/**
 * How many security notices of one kind for one account may wait at once,
 * so 5 in all. A member can cause their own notices at will, a password
 * change each, so without a cap one account could fill the notices'
 * places while the relay stalls. The cap is per kind (SEC-17) because
 * whoever has taken an account can change its password at will, and a cap
 * the kinds shared would let those notices crowd out the one that tells
 * the old address its email was changed. The job being sent does not
 * count, and one more past the cap is dropped as `lane_full`. One waiting
 * already tells the account's owner to look, so a second of its kind adds
 * nothing they need.
 */
export const NOTICE_PLACES_PER_KIND = 1;

const HOUR = 3600;
const DAY = 24 * HOUR;

/** One budget: at most `limit` sends in a sliding window of `seconds`. */
export type Budget = { limit: number; seconds: number };

/**
 * The budgets the queue charges, each when an email is sent and never when
 * it is asked for. `mail:to` counts per address, as an HMAC of it, the
 * mail a request without a session can cause. The three server-wide
 * buckets keep open sign-up links from using up the allowance for resets,
 * and keep strangers from using up the allowance for invitees.
 * `mail:account` is a member's own mail and `notice` the security notices,
 * both per account, so no stranger can reach them. Each kind of notice has
 * its own `notice` budget (SEC-17), so no number of one kind, such as the
 * password changes of someone who has taken the account, can spend the
 * budget of another, such as the notice to the address an email change
 * left. Each invite also has its own budget, `inviteMailBudget()`. An email change sends to an
 * address the member typed, so `mail:dest` counts that mail per
 * recipient, apart from `mail:to` so no stranger can spend it, and
 * `mail:changes` caps it server-wide, since many accounts could otherwise
 * flood one mailbox (D-261129-43). `campaignInvited` is
 * `mail:campaign-invited`, the sign-up mail of every campaign invite
 * across the server, kept apart from the owner's `invited`
 * (docs/design/m2-campaigns.md, section 7, D-261201-98), and
 * `campaignInvites` is `mail:campaign-invites`, every campaign invite
 * email across the server (D-261201-15).
 */
export const MAIL_BUDGETS = {
  to: { limit: 3, seconds: HOUR },
  open: { limit: 200, seconds: HOUR },
  members: { limit: 200, seconds: HOUR },
  invited: { limit: 100, seconds: HOUR },
  account: { limit: 5, seconds: HOUR },
  dest: { limit: 3, seconds: HOUR },
  changes: { limit: 100, seconds: HOUR },
  notice: { limit: 10, seconds: HOUR },
  campaignInvited: { limit: 100, seconds: HOUR },
  campaignInvites: { limit: 100, seconds: HOUR },
} as const satisfies Record<string, Budget>;

/**
 * Sign-up mail for the campaign invites one DM made, in a day, beside each
 * invite's own `mail:invite` (docs/design/m2-campaigns.md, section 7,
 * D-261201-100). A route reads it before it answers, and the queue takes a
 * slot when it sends.
 */
export const INVITED_BY: Budget = { limit: 50, seconds: DAY };

/**
 * What must still hold right before a send, read in the send's own
 * transaction. `address`: the account exists and still has the address the
 * job recorded, for mail whose link proves or acts on that address.
 * `link`: the email change link the job made still works, which covers the
 * account's auth epoch, a newer request and the session that asked.
 * `exists`: the account exists, for mail whose recipient is fixed, such as
 * a notice to an old address, or a campaign invite email, whose account is
 * the DM who sent it. `none`: a sign-up link to an address with no
 * account, which no account's change can stale.
 */
export type Recheck = "address" | "link" | "exists" | "none";

/** One budget a send takes a slot of: its key, and its family for a log line, which never shows the key. */
export type BudgetSlot = { family: string; key: string; budget: Budget };

/**
 * The invite a sign-up carries, as its mail is charged: its ID, how many
 * accounts it makes, and for a campaign invite the account that made it,
 * whose own budget the mail spends too. An owner's sign-up invite has no
 * `campaign`.
 */
export type InviteMail = { id: string; maxUses: number; campaign?: { madeBy: string } };

/**
 * Sign-up mail one invite can cause in a day, 3 for each account it makes
 * (D-261129-39), so a mistyped address or a lost email still leaves room
 * to ask again, and a leaked invite cannot mail strangers without end. A
 * route reads it before it answers, and the queue takes a slot when it
 * sends.
 */
export function inviteMailBudget(maxUses: number): Budget {
  return { limit: 3 * maxUses, seconds: DAY };
}

export const mailInviteKey = (inviteId: string) => `mail:invite:${inviteId}`;
export const mailInvitedByKey = (accountId: string) => `mail:invited-by:${accountId}`;

/**
 * Campaign invite emails one DM sends in a day, and those to one address,
 * as its HMAC, from every campaign in a day (docs/design/m2-campaigns.md,
 * section 7, D-261201-15). The route reads both before it answers, with
 * `mail:campaign-invites`, and the queue takes a slot of each when it
 * sends.
 */
export const INVITER: Budget = { limit: 20, seconds: DAY };
export const INVITEE: Budget = { limit: 3, seconds: DAY };
export const mailInviterKey = (accountId: string) => `mail:inviter:${accountId}`;
export const mailInviteeKey = (toKey: string) => `mail:invitee:${toKey}`;
export const MAIL_CAMPAIGN_INVITES_KEY = "mail:campaign-invites";

type KindRule = {
  /** The lane, given whether the job came from a sign-up that carries an invite. */
  lane: (invited: boolean) => Lane;
  /** The budgets to reserve, specific before site-wide (section 4.9, rule 5). */
  charges: (toKey: string, accountId: string | null, invite: InviteMail | null) => BudgetSlot[];
  recheck: Recheck;
};

const signupLane = (invited: boolean): Lane => (invited ? "protected" : "anonymous");
const always = (lane: Lane) => (): Lane => lane;

function needAccount(accountId: string | null): string {
  if (accountId === null) throw new Error("this email is charged to an account");
  return accountId;
}

const charge = (family: string, key: string, budget: Budget): BudgetSlot => ({ family, key, budget });
const toAddress = (toKey: string) => charge("mail:to", `mail:to:${toKey}`, MAIL_BUDGETS.to);
const siteWide = (name: "open" | "members" | "invited") => charge(`mail:${name}`, `mail:${name}`, MAIL_BUDGETS[name]);
/** A member's own mail, by account: a route reads it before it answers, and the queue takes a slot when it sends. */
export const mailAccountKey = (accountId: string) => `mail:account:${accountId}`;
const memberMail = (accountId: string | null) => [charge("mail:account", mailAccountKey(needAccount(accountId)), MAIL_BUDGETS.account)];
/** Mail to an address a member chose, by its HMAC: a route reads it before it answers, and the queue takes a slot when it sends. */
export const mailDestKey = (toKey: string) => `mail:dest:${toKey}`;
export const MAIL_CHANGES_KEY = "mail:changes";
/**
 * An email change's mail, the link and the "address taken" email alike,
 * so the budgets it spends never tell the two apart: the account's own,
 * the recipient's, then the server-wide cap.
 */
const chosenMail = (toKey: string, accountId: string | null) => [
  ...memberMail(accountId),
  charge("mail:dest", mailDestKey(toKey), MAIL_BUDGETS.dest),
  charge("mail:changes", MAIL_CHANGES_KEY, MAIL_BUDGETS.changes),
];
/**
 * An invited sign-up's own budgets: the invite's, then for a campaign
 * invite its maker's and the server-wide one for every campaign invite,
 * or for an owner's sign-up invite the invitees' server-wide one, so no
 * DM can spend the allowance of the owner's own invites (D-261201-98).
 */
const invitedMail = (invite: InviteMail) => [
  charge("mail:invite", mailInviteKey(invite.id), inviteMailBudget(invite.maxUses)),
  ...(invite.campaign
    ? [charge("mail:invited-by", mailInvitedByKey(invite.campaign.madeBy), INVITED_BY), charge("mail:campaign-invited", "mail:campaign-invited", MAIL_BUDGETS.campaignInvited)]
    : [siteWide("invited")]),
];
/**
 * A DM's campaign invite email: the DM's own budget, the recipient's,
 * then the server-wide one (section 4.9, rule 5). The DM is the account
 * the job is charged to, never the recipient, whom nothing looks up.
 */
const campaignInviteMail = (toKey: string, accountId: string | null) => [
  charge("mail:inviter", mailInviterKey(needAccount(accountId)), INVITER),
  charge("mail:invitee", mailInviteeKey(toKey), INVITEE),
  charge("mail:campaign-invites", MAIL_CAMPAIGN_INVITES_KEY, MAIL_BUDGETS.campaignInvites),
];
const notice =
  (kind: NoticeKind) =>
  (_toKey: string, accountId: string | null): BudgetSlot[] => [charge("notice", `notice:${kind}:${needAccount(accountId)}`, MAIL_BUDGETS.notice)];

/**
 * Each kind's rule. `toKey` is the recipient's HMAC (server/mail/queue.ts),
 * never the address itself, so `rate_events` never holds an address.
 */
export const KIND_RULES: Record<MailKind, KindRule> = {
  signup: { lane: signupLane, charges: (toKey, _account, invite) => [toAddress(toKey), ...(invite ? invitedMail(invite) : [siteWide("open")])], recheck: "none" },
  account_exists: { lane: signupLane, charges: (toKey, _account, invite) => [toAddress(toKey), ...(invite ? invitedMail(invite) : [siteWide("members")])], recheck: "address" },
  reset: { lane: always("anonymous"), charges: (toKey) => [toAddress(toKey), siteWide("members")], recheck: "address" },
  confirm: { lane: always("protected"), charges: (_toKey, account) => memberMail(account), recheck: "address" },
  email_change: { lane: always("protected"), charges: chosenMail, recheck: "link" },
  address_taken: { lane: always("protected"), charges: chosenMail, recheck: "exists" },
  // The DM's account must still exist at the send, beside the job's own
  // role check under the campaign's lock (docs/design/m2-campaigns.md,
  // section 6). The recipient has no rule: the invite is not bound to it.
  campaign_invite: { lane: always("protected"), charges: campaignInviteMail, recheck: "exists" },
  password_changed: { lane: always("protected"), charges: notice("password_changed"), recheck: "exists" },
  password_reset: { lane: always("protected"), charges: notice("password_reset"), recheck: "exists" },
  email_changed: { lane: always("protected"), charges: notice("email_changed"), recheck: "exists" },
  sso_linked: { lane: always("protected"), charges: notice("sso_linked"), recheck: "exists" },
  sso_unlinked: { lane: always("protected"), charges: notice("sso_unlinked"), recheck: "exists" },
};
