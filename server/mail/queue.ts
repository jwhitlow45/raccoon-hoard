import type pg from "pg";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import { CAMPAIGN_INVITE_PLACES, INVITED_PLACES, isNotice, KIND_RULES, LANE_SIZE, NOTICE_PLACES, NOTICE_PLACES_PER_KIND, type InviteMail, type Lane, type MailKind } from "./budgets.ts";
import type { EmailText } from "./texts.ts";
import { responseCodeOf, type MailTransport } from "./transport.ts";

/**
 * The mail queue (docs/design/m1-accounts.md, section 5): in memory, one
 * worker per process, one email at a time.
 *
 * A route that sends email answers first and queues a job, so nothing
 * that depends on the address runs before the answer (section 4.8). The
 * job does its work when its turn comes, in one transaction: it charges
 * the email's budgets, then does what the email needs, such as storing
 * a link's token, and the worker then checks the email's own rule against
 * the account with one read by its ID. Only once that commits does the
 * email go to the transport. So an email is charged when it is sent and
 * never when it is asked for, a budget that is spent writes nothing, and
 * an account deleted or changed through any app instance or the admin
 * command stops the mail still waiting for it.
 *
 * A send already handed to the transport finishes, since SMTP cannot take
 * it back, and it holds only a link or a notice. The queue stays simple at
 * a cost: a restart drops what waits, security notices included.
 */

/** Where the queue writes its lines: kinds and account IDs only, never an address, a token or a relay's text (Appendix I). */
export type MailLog = {
  info(fields: Record<string, unknown>, msg: string): void;
  warn(fields: Record<string, unknown>, msg: string): void;
  error(fields: Record<string, unknown>, msg: string): void;
};

/** An account as a job saw it: its ID, and its address at that moment. */
export type BoundAccount = { id: string; email: string };

/** The email a job's prepare step hands the worker. */
export type Prepared = {
  kind: MailKind;
  /** The recipient, in normalizeEmail()'s form. */
  to: string;
  email: EmailText;
  /** The account the email is about, with the address it was made for. Every kind but `signup` names one. */
  account?: BoundAccount;
  /** For an email change link: whether the link still works, read in the send's transaction. */
  linkLive?: (tx: Queryable) => Promise<boolean>;
};

/**
 * Takes one slot of every budget an email of `kind` to `to` is charged to,
 * or throws when one is spent, which rolls the job back. Called by a job's
 * prepare step before it locks any row, as section 4.9's rule 5 orders
 * locks, and once for the email it returns.
 */
export type Charge = (kind: MailKind, to: string, accountId?: string) => Promise<void>;

export type MailJob = {
  /** What the job sends. A sign-up can turn out to send `account_exists` instead, but its lane is set by what it was queued as. */
  kind: MailKind;
  /** The invite a sign-up carries: the protected lane, its share of the invited places, and the invite's own budgets (server/mail/budgets.ts). */
  invite?: InviteMail;
  /** For mail bound to an account when it is queued: the account and its address then. */
  account?: BoundAccount;
  /**
   * Runs in the worker's transaction when the job's turn comes. It calls
   * `charge` first, then does what the email needs, and returns the email,
   * or null when there is nothing to send, such as a reset for an address
   * no account uses. Throwing rolls everything back.
   */
  prepare(tx: pg.PoolClient, charge: Charge): Promise<Prepared | null>;
};

export type MailQueueDeps = {
  pool: pg.Pool;
  limits: SlowLimits;
  transport: MailTransport;
  /**
   * The HMAC that stands in for an address in `mail:to` keys (section 6),
   * so `rate_events` never holds an address. The caller passes the one the
   * sign-in limits use, so both count one address alike.
   */
  addressKey: (email: string) => string;
  log: MailLog;
};

/** Why a job ended without a send, as its `email dropped` line says. */
export type DropReason = "lane_full" | "closed" | "account_deleted" | "account_gone" | "address_changed" | "link_dead" | "nothing_to_send";

/** A budget the email was charged to was spent: the job wrote nothing. */
class Skipped extends Error {
  readonly limit: string;
  constructor(limit: string) {
    super("skipped");
    this.limit = limit;
  }
}

/** The email's rule no longer holds: the job wrote nothing. */
class Dropped extends Error {
  readonly reason: DropReason;
  readonly accountId: string | undefined;
  constructor(reason: DropReason, accountId: string | undefined) {
    super("dropped");
    this.reason = reason;
    this.accountId = accountId;
  }
}

/** How many jobs may wait in the lane when this one asks for a place: the protected lane's last places are the notices' alone. */
function roomFor(job: MailJob, lane: Lane): number {
  return lane === "protected" && !isNotice(job.kind) ? LANE_SIZE - NOTICE_PLACES : LANE_SIZE;
}

/** Whether two jobs are security notices of one kind for one account, which share a cap. */
function sameNotice(a: MailJob, b: MailJob): boolean {
  return isNotice(a.kind) && a.kind === b.kind && a.account !== undefined && a.account.id === b.account?.id;
}

/**
 * Mail an invite causes, which holds at most `INVITED_PLACES`: sign-up
 * mail from an owner's sign-up invite or from a campaign invite, and a
 * DM's campaign invite emails.
 */
function causedByInvite(job: MailJob): boolean {
  return job.invite !== undefined || job.kind === "campaign_invite";
}

/**
 * Mail a campaign causes, which holds at most `CAMPAIGN_INVITE_PLACES` of
 * the invited places: sign-up mail from a campaign invite, and campaign
 * invite emails (D-261201-113).
 */
function causedByCampaign(job: MailJob): boolean {
  return job.invite?.campaign !== undefined || job.kind === "campaign_invite";
}

/**
 * Whether one more job would pass a cap on the jobs like it already
 * waiting: mail invites cause, the part of it campaigns cause, or one
 * account's notices of one kind.
 */
function overCap(job: MailJob, lane: MailJob[]): boolean {
  if (causedByInvite(job) && lane.filter(causedByInvite).length >= INVITED_PLACES) return true;
  if (causedByCampaign(job) && lane.filter(causedByCampaign).length >= CAMPAIGN_INVITE_PLACES) return true;
  return isNotice(job.kind) && job.account !== undefined && lane.filter((waiting) => sameNotice(waiting, job)).length >= NOTICE_PLACES_PER_KIND;
}

function chargeId(kind: MailKind, to: string, accountId: string | undefined): string {
  return `${kind}\0${to}\0${accountId ?? ""}`;
}

export class MailQueue {
  readonly #deps: MailQueueDeps;
  readonly #lanes: Record<Lane, MailJob[]> = { protected: [], anonymous: [] };
  #running: Promise<void> | null = null;
  #closed = false;

  constructor(deps: MailQueueDeps) {
    this.#deps = deps;
  }

  /** Queues a job, or drops it when its lane is full or the queue has closed. True when it was queued. */
  enqueue(job: MailJob): boolean {
    const fields = { kind: job.kind, ...(job.account ? { accountId: job.account.id } : {}) };
    if (this.#closed) {
      this.#deps.log.info({ ...fields, reason: "closed" satisfies DropReason }, "email dropped");
      return false;
    }
    const laneName = KIND_RULES[job.kind].lane(job.invite !== undefined);
    const lane = this.#lanes[laneName];
    if (lane.length >= roomFor(job, laneName) || overCap(job, lane)) {
      this.#deps.log.warn({ ...fields, reason: "lane_full" satisfies DropReason }, "email dropped");
      return false;
    }
    lane.push(job);
    this.#deps.log.info(fields, "email queued");
    this.#kick();
    return true;
  }

  /**
   * Drops the jobs waiting for an account this process just deleted, after
   * the deletion commits. A job already running finds the account gone in
   * its own transaction, as does one queued by another app instance.
   */
  dropAccount(accountId: string): number {
    let dropped = 0;
    for (const name of ["protected", "anonymous"] as const) {
      const kept = this.#lanes[name].filter((job) => job.account?.id !== accountId);
      dropped += this.#lanes[name].length - kept.length;
      for (const job of this.#lanes[name]) {
        if (job.account?.id === accountId) this.#deps.log.info({ kind: job.kind, accountId, reason: "account_deleted" satisfies DropReason }, "email dropped");
      }
      this.#lanes[name] = kept;
    }
    return dropped;
  }

  /** How many jobs wait in each lane, the running one apart. */
  waiting(): Record<Lane, number> {
    return { protected: this.#lanes.protected.length, anonymous: this.#lanes.anonymous.length };
  }

  /** Resolves once nothing waits and nothing runs. */
  async idle(): Promise<void> {
    while (this.#running) await this.#running;
  }

  /**
   * Stops the queue: every waiting job is dropped and logged, and the
   * promise resolves once the running one, if any, has finished.
   */
  async close(): Promise<void> {
    this.#closed = true;
    for (const name of ["protected", "anonymous"] as const) {
      for (const job of this.#lanes[name]) this.#deps.log.info({ kind: job.kind, ...(job.account ? { accountId: job.account.id } : {}), reason: "closed" satisfies DropReason }, "email dropped");
      this.#lanes[name] = [];
    }
    await this.idle();
  }

  #kick(): void {
    if (this.#running || this.#closed) return;
    // #run reports each job's own failures, so only a logger that throws
    // reaches this catch, and the worker must outlive it.
    this.#running = this.#drain()
      .catch(() => undefined)
      .finally(() => {
        this.#running = null;
        // A job queued while the last one finished saw the worker still running.
        if (this.#lanes.protected.length + this.#lanes.anonymous.length > 0) this.#kick();
      });
  }

  async #drain(): Promise<void> {
    for (let job = this.#next(); job; job = this.#next()) await this.#run(job);
  }

  /** Protected mail first, so no flood of anonymous requests can hold it back. */
  #next(): MailJob | undefined {
    if (this.#closed) return undefined;
    return this.#lanes.protected.shift() ?? this.#lanes.anonymous.shift();
  }

  async #run(job: MailJob): Promise<void> {
    const { log } = this.#deps;
    let prepared: Prepared;
    try {
      prepared = await withTx(this.#deps.pool, (tx) => this.#prepare(tx, job));
    } catch (err) {
      const accountId = err instanceof Dropped ? err.accountId : job.account?.id;
      const fields = { kind: job.kind, ...(accountId ? { accountId } : {}) };
      if (err instanceof Skipped) log.info({ ...fields, limit: err.limit }, "email skipped");
      else if (err instanceof Dropped) log.info({ ...fields, reason: err.reason }, "email dropped");
      // The job's own failure, such as the database's: the logger keeps only its type, message and stack.
      else log.error({ ...fields, err }, "email failed");
      return;
    }
    const fields = { kind: prepared.kind, ...(prepared.account ? { accountId: prepared.account.id } : {}) };
    try {
      await this.#deps.transport.send({ to: prepared.to, email: prepared.email });
    } catch (err) {
      // The relay's code alone: its text can quote the address, as in `550 <bree@example.com>: rejected`.
      const responseCode = responseCodeOf(err);
      log.warn({ ...fields, ...(responseCode !== undefined ? { responseCode } : {}) }, "email failed");
      return;
    }
    log.info(fields, "email sent");
  }

  /** The job's transaction: its charge and its work, then the email's rule, all or nothing. */
  async #prepare(tx: pg.PoolClient, job: MailJob): Promise<Prepared> {
    const charged = new Set<string>();
    const charge: Charge = async (kind, to, accountId) => {
      const toKey = this.#deps.addressKey(to);
      for (const slot of KIND_RULES[kind].charges(toKey, accountId ?? null, job.invite ?? null)) {
        if ((await this.#deps.limits.reserve(tx, slot.key, slot.budget.seconds, slot.budget.limit)) !== null) throw new Skipped(slot.family);
      }
      charged.add(chargeId(kind, to, accountId));
    };
    const prepared = await job.prepare(tx, charge);
    if (prepared === null) throw new Dropped("nothing_to_send", job.account?.id);
    // Guards on the job's own code: an email never goes uncharged, and never about another account than the one queued.
    if (!charged.has(chargeId(prepared.kind, prepared.to, prepared.account?.id))) throw new Error(`a ${prepared.kind} email was not charged to its budgets`);
    if (job.account && (prepared.account?.id !== job.account.id || prepared.account.email !== job.account.email)) {
      throw new Error("an email bound to an account when queued must name that account and the address it had");
    }
    const reason = await recheck(tx, prepared);
    if (reason !== null) throw new Dropped(reason, prepared.account?.id);
    return prepared;
  }
}

/**
 * The email's own rule (budgets.ts, Recheck), right before the send. The
 * read locks the account's row, so a deletion or an address change through
 * any instance either commits before it, and stops the email, or waits
 * until the job has committed and its email is on its way.
 */
async function recheck(tx: pg.PoolClient, prepared: Prepared): Promise<DropReason | null> {
  const rule = KIND_RULES[prepared.kind].recheck;
  if (rule === "none") return null;
  const account = prepared.account;
  if (!account) throw new Error(`a ${prepared.kind} email names its account`);
  const { rows } = await tx.query<{ email: string }>("select email from users where id = $1 for update", [account.id]);
  const row = rows[0];
  if (!row) return "account_gone";
  if (rule === "address" && row.email !== account.email) return "address_changed";
  if (rule === "link") {
    if (!prepared.linkLive) throw new Error("an email change link comes with its check");
    if (!(await prepared.linkLive(tx))) return "link_dead";
  }
  return null;
}
