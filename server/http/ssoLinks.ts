import type { FastifyInstance, FastifyRequest } from "fastify";
import { UnlinkBody, type AccountSso, type SensitiveChange } from "#shared/accounts.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { readAccount } from "../accounts/account.ts";
import { checkCurrentPassword, lockForChange, proofCounts } from "../accounts/reauth.ts";
import { HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { endSessions, type SessionContext } from "../auth/sessions.ts";
import { afterCommit, withTx, type Queryable } from "../auth/tx.ts";
import { noticeJob } from "../mail/jobs.ts";
import { linkedAccount, linkIdentity, linkOf, unlink, type Identity } from "../sso/identities.ts";
import { heldProof, saveProof } from "../sso/proofs.ts";
import { askAbout, beginTrip, spendTrip, useQuestion, type Began, type ConfirmTrip, type LinkTrip, type Named } from "../sso/trips.ts";
import type { AuthDeps } from "./deps.ts";

/** One code for every way a trip or its question is not this browser's to end, or not any more. */
export const expired = () => new HttpError(400, "sso_expired");

/**
 * What a signed-in account does with its person at the provider
 * (docs/design/sso.md, sections 3.2 and 3.3): linking them, unlinking them,
 * and confirming a sensitive change with a fresh sign-in as them. A link
 * takes the current password before the trip. The session that began a
 * trip ends it and answers its question, with the account's auth epoch
 * unmoved, so a stolen session cookie links nobody.
 */
export function ssoLinks(deps: AuthDeps, issuer: string) {
  const { pool, config, sessions, mail } = deps;

  /** The session that began the trip, still the browser's own, or `400 sso_expired`. */
  async function sameSession(req: FastifyRequest, began: Began): Promise<SessionContext> {
    const session = await sessions.session(req);
    if (session?.sessionId !== began.session.sessionId) throw expired();
    return session;
  }

  /** The account's row lock with its epoch and session as the trip's start left them, or `400 sso_expired`. */
  async function lockAsBegun(tx: Queryable, { session, epoch }: Began): Promise<void> {
    try {
      await lockForChange(tx, session, { epoch });
    } catch (err) {
      throw err instanceof HttpError ? expired() : err;
    }
  }

  /** `409 sso_linked` for an account that has a link, and `409 sso_taken`, with whom the page names, for a person another account has. */
  async function requireFree(tx: Queryable, accountId: string, who: Identity & { label: string }): Promise<void> {
    if (await linkOf(tx, accountId, issuer)) throw new HttpError(409, "sso_linked");
    if ((await linkedAccount(tx, who)) !== null) throw taken(who);
  }
  const taken = ({ label }: { label: string }) => new HttpError(409, "sso_taken", { extra: { label } });

  /** Checks the current password and gives the trip a link needs, which `begin()` stores. */
  async function toLink(req: FastifyRequest, password: string): Promise<LinkTrip> {
    const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
    // Before the password, so a page behind another tab's link costs no try of it.
    if (await linkOf(pool, session.accountId, issuer)) throw new HttpError(409, "sso_linked");
    const { epoch } = await checkCurrentPassword(deps, req, session.accountId, password);
    return { kind: "link", session, epoch };
  }

  /**
   * The trip that confirms one change, for an account whose proof would
   * count. With passwords on, an account that has one uses it.
   */
  async function toConfirm(req: FastifyRequest, change: SensitiveChange): Promise<ConfirmTrip> {
    const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
    const { rows } = await pool.query<{ has_password: boolean; auth_epoch: number }>("select password_hash is not null as has_password, auth_epoch from users where id = $1", [session.accountId]);
    const row = rows[0];
    if (!row) throw new HttpError(401, "no_session");
    if (!proofCounts(config, row.has_password)) throw new HttpError(409, "sso_use_password");
    if (!(await linkOf(pool, session.accountId, issuer))) throw new HttpError(409, "sso_not_linked");
    return { kind: "confirm", change, session, epoch: row.auth_epoch };
  }

  /** Stores the trip under the account's lock, so a session that ended meanwhile answers as one, never as a broken reference. */
  async function begin(token: string, trip: LinkTrip | ConfirmTrip): Promise<void> {
    await withTx(pool, async (tx) => {
      await lockForChange(tx, trip.session, trip);
      await beginTrip(tx, token, trip);
    });
  }

  /**
   * Saves the proof a fresh sign-in gives, and its token for this browser's
   * cookie. The link is read under the account's lock, so the person is the
   * one linked now, not the one linked as the trip began.
   */
  async function confirm(req: FastifyRequest, token: string, trip: ConfirmTrip, who: Identity): Promise<string> {
    const { accountId } = trip.session;
    return withTx(pool, async (tx) => {
      await lockAsBegun(tx, trip);
      const link = await linkOf(tx, accountId, issuer);
      if (link === null) throw new HttpError(409, "sso_not_linked");
      if (link.subject !== who.subject) {
        req.log.info({ accountId, reason: "wrong_person" }, "sso failed");
        throw new HttpError(403, "sso_wrong_person");
      }
      if (!(await spendTrip(tx, token))) throw expired();
      afterCommit(tx, () => req.log.info({ accountId, change: trip.change }, "sso confirmed"));
      return saveProof(tx, trip.change, trip.session, trip.epoch);
    });
  }

  /** Puts the question whether this is the person to link, or says at once why they can't be. */
  async function ask(token: string, trip: LinkTrip, who: Named): Promise<void> {
    await withTx(pool, async (tx) => {
      await lockAsBegun(tx, trip);
      await requireFree(tx, trip.session.accountId, who);
      if (!(await askAbout(tx, token, who))) throw expired();
    });
  }

  /**
   * Links whom the question names. The account's lock comes first, as in
   * every change of it, then the question's row, and the identity's key
   * last, which decides between two accounts that link one person at once.
   */
  async function link(req: FastifyRequest, token: string, began: Began, who: Named): Promise<void> {
    const { accountId } = await sameSession(req, began);
    await withTx(pool, async (tx) => {
      await lockAsBegun(tx, began);
      if (!(await useQuestion(tx, token))) throw expired();
      await requireFree(tx, accountId, who);
      // One at an earlier provider, which counts for nothing now.
      await unlink(tx, accountId);
      if (!(await linkIdentity(tx, who, accountId))) throw taken(who);
      const account = await readAccount(tx, accountId, deps.email);
      // The row is locked by this transaction, so it is there.
      if (!account) throw new Error("a locked account was not there");
      afterCommit(tx, () => req.log.info({ accountId }, "sso linked"));
      if (mail) afterCommit(tx, () => mail.enqueue(noticeJob(config, "sso_linked", { id: accountId, email: account.email })));
    });
  }

  async function register(app: FastifyInstance): Promise<void> {
    await app.register(async (r) => {
      r.get("/api/account/sso", async (req): Promise<AccountSso> => {
        const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
        const link = await linkOf(pool, session.accountId, issuer);
        const held = await heldProof(pool, req, config, session);
        return { link: link && { label: link.label, linkedAt: link.linkedAt.toISOString() }, confirmed: held?.change ?? null };
      });

      // Every other device goes, since one of them may be why the person unlinks (D-261223-512).
      r.delete("/api/account/sso", async (req, reply) => {
        const { password } = parseBody(UnlinkBody, req.body);
        const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
        const { accountId } = session;
        const current = await readAccount(pool, accountId, deps.email);
        if (!current) throw new HttpError(401, "no_session");
        // An unlink that left no way in would lock the person out. The epoch the check reads holds this to the lock below.
        if (!current.hasPassword || !config.passwordLogin) throw new HttpError(409, "sso_only_way_in");
        const { epoch } = await checkCurrentPassword(deps, req, accountId, password);
        await withTx(pool, async (tx) => {
          await lockForChange(tx, session, { epoch });
          if (!(await unlink(tx, accountId))) return;
          await endSessions(tx, accountId, { allBut: session.sessionId }, "unlinked", req.log);
          const account = await readAccount(tx, accountId, deps.email);
          if (!account) throw new Error("a locked account was not there");
          afterCommit(tx, () => req.log.info({ accountId }, "sso unlinked"));
          if (mail) afterCommit(tx, () => mail.enqueue(noticeJob(config, "sso_unlinked", { id: accountId, email: account.email })));
        });
        return reply.code(204).send();
      });
    });
  }

  return { toLink, toConfirm, begin, sameSession, ask, link, confirm, register };
}
