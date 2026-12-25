import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DeleteAccountBody, EmailChangeBody, LookBody, NameBody, PasswordChangeBody, type Account, type Look, type SignedOut } from "#shared/accounts.ts";
import type { OnlyDmCampaign } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { emailInUse, readAccount, setDisplayName, setEmail, setLook } from "../accounts/account.ts";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { authorizeChange, lockForChange } from "../accounts/reauth.ts";
import { addressHmac } from "../auth/addressKey.ts";
import { budgetSpent, limitIp, limitKey } from "../auth/budgets.ts";
import { enforce, enforceNamed, HttpError, parseBody, requireBoundSession, requireSession } from "../auth/http.ts";
import { hashPassword } from "../auth/passwords.ts";
import { requireNewPassword } from "../auth/pwned.ts";
import { afterRotation, endSessions } from "../auth/sessions.ts";
import { afterCommit, withTx } from "../auth/tx.ts";
import { afterKeepsADm, deletionCampaigns, keepsADmViolation, lockForDeletion, MemberSetGrew, OnlyDm, onlyDmCampaigns, retryIfMemberSetGrew } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import { SHORT_READ } from "../live/holds.ts";
import { mailAccountKey, MAIL_BUDGETS, MAIL_CHANGES_KEY, mailDestKey } from "../mail/budgets.ts";
import { answerThenQueue, emailChangeJob, noticeJob } from "../mail/jobs.ts";
import { noteDeletedAccount } from "../restore.ts";
import { linkOf } from "../sso/identities.ts";
import { clearTripCookie, closeTrip, tripToken } from "../sso/trips.ts";
import type { AuthDeps } from "./deps.ts";

/** Sent with every sign-out, so the browser drops what it cached and stored for the account. */
export const CLEAR_SITE_DATA = '"cache", "storage"';

/** How long a deletion whose campaigns kept changing waits before it tries again, as a full hashing queue's `429 busy` does. */
const BUSY_RETRY_SECONDS = 2;

/** **Delete account**'s refusal while the account is the only DM of a campaign, naming each, so the page can link to it. */
function onlyDmRefusal(campaigns: OnlyDmCampaign[]): HttpError {
  return new HttpError(409, "only_dm", { extra: { campaigns } });
}

/**
 * The signed-in account, its changes and sign-out (docs/design/m1-accounts.md,
 * sections 3, 4.3 and 4.6). The routes open their own scope, as
 * RaccoonVTT's route modules do, so CodeQL's rate limiting check can
 * follow them to the request limiter.
 *
 * A password change, an email change and **Delete account** need the
 * current password or what stands in for it (`authorizeChange()`), and each writes only under
 * the account's row lock, with the epoch that check read still current
 * and this session still there (`lockForChange()`), so a check made before
 * another change cannot finish after it. With email, an email change
 * writes only in its mail job, which checks the epoch under the same lock
 * and binds its link to this session.
 *
 * Every change names the session of the page that sent it
 * (docs/design/m6-players.md, D-261223-615). Without it a tab left open
 * would act for whichever account signed in here since. The name and the
 * look ask for no password at all, and the others would take one that both
 * accounts have.
 */
export async function registerAccountRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits, mail } = deps;

  /**
   * Has the browser drop everything of the account that leaves it: the
   * session, what it stored, and a trip to the sign-in provider, whose
   * return in another tab would sign the last person in again.
   */
  function clearDevice(req: FastifyRequest, reply: FastifyReply): void {
    sessions.clearCookie(reply);
    if (config.sso !== null || tripToken(req, config) !== null) clearTripCookie(reply, config);
    reply.header("clear-site-data", CLEAR_SITE_DATA);
  }

  /**
   * Ends the trip to the sign-in provider that a device which leaves is on,
   * and gives the session it made, which its caller ends. It comes before
   * the caller's own transaction, so nothing the trip could still make
   * comes after it.
   */
  function leaveTrip(req: FastifyRequest): Promise<{ id: string; accountId: string } | null> {
    const trip = tripToken(req, config);
    return trip === null ? Promise.resolve(null) : closeTrip(pool, trip);
  }

  await app.register(async (r) => {
    r.get("/api/account", async (req, reply): Promise<{ account: Account; sessionId: string }> => {
      const session = await requireSession(sessions, req);
      const account = await readAccount(pool, session.accountId, deps.email);
      // Deleting an account deletes its sessions, so this is only a deletion committed since the lookup.
      if (!account) throw new HttpError(401, "no_session");
      // The session's own ID, which a screen names on each request that acts for the account (D-261202-34). It is no
      // credential: only the cookie's token signs a request in, and this ID is the session's row in the list.
      return { account, sessionId: session.sessionId };
    });

    r.post("/api/account/name", async (req, reply): Promise<{ account: Account }> => {
      const { displayName } = parseBody(NameBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const account = await setDisplayName(pool, session.accountId, displayName, deps.email);
      if (!account) throw new HttpError(401, "no_session");
      req.log.info({ accountId: account.id }, "name changed");
      return { account };
    });

    // The log says that the look changed and never what to: a size and a font for easier reading say something about a person.
    r.post("/api/account/look", async (req, reply): Promise<{ look: Look }> => {
      const look = parseBody(LookBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      if (!(await setLook(pool, session.accountId, look))) throw new HttpError(401, "no_session");
      req.log.info({ accountId: session.accountId }, "look changed");
      return { look };
    });

    r.post("/api/account/password", async (req, reply) => {
      const body = parseBody(PasswordChangeBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const by = await authorizeChange(deps, req, session, "password", body.password);
      const current = await readAccount(pool, session.accountId, deps.email);
      if (!current) throw new HttpError(401, "no_session");
      await requireNewPassword(deps, body.newPassword, { email: current.email, displayName: current.displayName }, req.log);
      const passwordHash = await hashPassword(hasher, body.newPassword);

      const changed = await withTx(pool, async (tx) => {
        await lockForChange(tx, session, by);
        // A new epoch voids every link and every check made before this one (section 4.1).
        await tx.query("update users set password_hash = $2, auth_epoch = auth_epoch + 1 where id = $1", [session.accountId, passwordHash]);
        await tx.query("delete from email_tokens where user_id = $1 and purpose in ('reset', 'email_change') and used_at is null", [session.accountId]);
        await endSessions(tx, session.accountId, { allBut: session.sessionId }, "password_change", req.log);
        const row = await sessions.rotate(tx, req, session);
        const account = await readAccount(tx, session.accountId, deps.email);
        // The row is locked by this transaction, so it is there.
        if (!account) throw new Error("a locked account was not there");
        afterCommit(tx, () => req.log.info({ accountId: session.accountId }, "password changed"));
        // At the commit, not after the answer, so a client that hangs up cannot keep the notice from going (section 5).
        if (mail) afterCommit(tx, () => mail.enqueue(noticeJob(config, "password_changed", { id: account.id, email: account.email })));
        return { row, account };
      });
      sessions.setCookie(reply, changed.row.token);
      afterRotation(reply, changed.row.id);
      return { account: changed.account };
    });

    // With email, the answer is the same `202 {}` whether or not the new
    // address has an account (section 4.8): everything that reads it runs
    // in the mail job after the answer, and the account keeps its address
    // until the link's Confirm is tapped (server/http/emailLinks.ts).
    // Without email the change is made at once, and an address in use
    // answers `409 email_taken`, which such a server cannot hide. Reaching
    // that answer takes a session and its current password, and each one
    // counts as a failure from the client's address, under that count's
    // lock, as sign-up from an invite counts it.
    r.post("/api/account/email", async (req, reply) => {
      const body = parseBody(EmailChangeBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      // Named in the answer, so the page can tell the account's own mail allowance from too many tries of its password.
      if (mail) {
        enforceNamed(await budgetSpent(limits, mailAccountKey(session.accountId), MAIL_BUDGETS.account), "mail:account", req.log);
        // The new address's budget and the server-wide one are charged alike
        // whether or not the address has an account, so a refusal here says
        // nothing about it (D-261129-43).
        enforceNamed(await budgetSpent(limits, mailDestKey(addressHmac(deps.addressKey, body.email)), MAIL_BUDGETS.dest), "mail:dest", req.log);
        enforceNamed(await budgetSpent(limits, MAIL_CHANGES_KEY, MAIL_BUDGETS.changes), "mail:changes", req.log);
      }
      const current = await readAccount(pool, session.accountId, deps.email);
      if (!current) throw new HttpError(401, "no_session");
      if (body.email === current.email) throw new HttpError(400, "invalid_body", { extra: { field: "email" } });
      const by = await authorizeChange(deps, req, session, "email", body.password);

      if (mail) {
        // The change itself waits for the link, so a proof is used up by asking for it, before the job can run.
        if (by.proof) await withTx(pool, (tx) => lockForChange(tx, session, by));
        req.log.info({ accountId: session.accountId }, "email change requested");
        const job = emailChangeJob(config.publicOrigin, { id: current.id, email: current.email }, { accountId: current.id, epoch: by.epoch, sessionId: session.sessionId }, body.email);
        return answerThenQueue(reply, mail, job, 202);
      }

      const ip = limitIp(req, config);
      // Null when the address is taken: the failure row is written with the answer's commit, under the count's lock.
      let changed: Account | null;
      try {
        changed = await withTx(pool, async (tx) => {
          // The failure count's lock before the account's row (section 4.9, rule 5).
          enforce(await limits.lockedDelay(tx, limitKey.signinIp(ip)), "signin:ip", req.log);
          await lockForChange(tx, session, by);
          // The answer commits, so it uses a proof up, and each address tried that way costs a sign-in at the provider.
          if (await emailInUse(tx, body.email)) {
            await limits.record(tx, [limitKey.signinIp(ip)]);
            return null;
          }
          // A new epoch voids every link and every check made before this one (section 4.1).
          await setEmail(tx, session.accountId, body.email, { confirmed: false });
          await tx.query("delete from email_tokens where user_id = $1 and used_at is null", [session.accountId]);
          await endSessions(tx, session.accountId, { allBut: session.sessionId }, "email_change", req.log);
          const account = await readAccount(tx, session.accountId, deps.email);
          // The row is locked by this transaction, so it is there.
          if (!account) throw new Error("a locked account was not there");
          afterCommit(tx, () => req.log.info({ accountId: session.accountId }, "email changed"));
          return account;
        });
      } catch (err) {
        // Another account took the address since the check above. It
        // passed the locked check and a hash, so the hashing queue bounds
        // these as it bounds sign-in failures.
        if (err instanceof HttpError && err.code === "email_taken") await limits.record(pool, [limitKey.signinIp(ip)]);
        throw err;
      }
      if (!changed) throw new HttpError(409, "email_taken");
      return { account: changed };
    });

    // It can't be undone: the account's personal data goes at once, as the
    // assurance case asks, so the page warns instead of offering an undo.
    // The only DM of a campaign hands it on or deletes it first
    // (docs/design/m2-campaigns.md, section 5.6), which is read before the
    // current password, so the refusal costs no check, and again under
    // every lock the deletion takes.
    r.delete("/api/account", async (req, reply) => {
      const { password } = parseBody(DeleteAccountBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const account = { account: session.accountId };
      const sole = await withScope(pool, account, (tx) => onlyDmCampaigns(tx, session.accountId));
      if (sole.length > 0) throw onlyDmRefusal(sole);
      const by = await authorizeChange(deps, req, session, "delete", password);
      const made = await leaveTrip(req);
      if (made !== null && made.accountId !== session.accountId) await withTx(pool, (tx) => endSessions(tx, made.accountId, { one: made.id }, "sign_out", req.log));
      let campaigns: string[];
      try {
        // Its campaigns' executors first, in ascending ID, then the transaction, which finds any campaign joined
        // since and tries again with it (docs/design/m5-coediting.md, section 5.2): a departure from each, then its
        // sockets close `4001`.
        campaigns = await retryIfMemberSetGrew(async () => {
          const held = await withScope(pool, account, (tx) => deletionCampaigns(tx, session.accountId), SHORT_READ);
          const write = () =>
            withScope(pool, account, async (tx) => {
              const locked = await lockForDeletion(tx, session.accountId, () => lockForChange(tx, session, by));
              if (locked.some((id) => !held.includes(id))) throw new MemberSetGrew();
              await deleteAccount(tx, session.accountId, { by: "self", log: req.log });
              return locked;
            });
          return held.length === 0 ? write() : deps.holds.run(req, session.accountId, { campaigns: held, narrows: "own", record: null }, write);
        });
      } catch (err) {
        if (err instanceof OnlyDm) throw onlyDmRefusal(err.campaigns);
        // A race the locks missed, which the trigger refused. Its error names no campaign, so they are read again.
        if (keepsADmViolation(err)) {
          const after = afterKeepsADm(await withScope(pool, account, (tx) => onlyDmCampaigns(tx, session.accountId)));
          if ("onlyDm" in after) throw onlyDmRefusal(after.onlyDm);
          throw new HttpError(429, "busy", { retryAfter: BUSY_RETRY_SECONDS });
        }
        if (err instanceof MemberSetGrew) throw new HttpError(429, "busy", { retryAfter: BUSY_RETRY_SECONDS });
        throw err;
      }
      // This process's waiting mail for the account goes now. Another
      // instance's worker finds the account gone before it sends.
      deps.mail?.dropAccount(session.accountId);
      // Beside the record the deletion's trigger wrote, so a restore of an older backup deletes the account again
      // even when the database was lost with that record (docs/design/m4b-images.md, section 5.10).
      await noteDeletedAccount(deps.config.IMAGE_DIR, session.accountId, req.log);
      // The files of its own images, which the deletion queued, go to the image trash, read from the queue now that the
      // deletion committed (docs/design/m4b-images.md, section 5.10).
      deps.imageCleanup.moveAfter(campaigns);
      // The account's names left in reader lists, which the deletion only marked for the cleanup (D-261223-44).
      for (const campaignId of campaigns) deps.readerCleanups.after(campaignId, [session.accountId]);
      clearDevice(req, reply);
      return reply.code(204).send();
    });

    // Sign out answers the same with or without a live session, as
    // RaccoonVTT's sign-outs do, so a device whose session already ended
    // elsewhere still clears its cookie and its stored data. A token a
    // password change replaced in the last 2 minutes still ends its
    // session here, and only here (D-261129-40), for a tab that read the
    // cookie before another tab's change answered. An account linked at
    // the sign-in provider is told so, since the provider's own session
    // goes on and the page warns whoever is next. A session that a trip to
    // the provider made for this browser ends too, since its cookie may
    // still be on its way (docs/design/sso.md, D-261223-519).
    r.delete("/api/session", async (req, reply): Promise<SignedOut | undefined> => {
      const row = await sessions.signOutTarget(req);
      const made = await leaveTrip(req);
      // In ascending account order, as startSession() locks them (docs/design/m1-accounts.md, section 4.9, rule 5).
      const leaving = [row, made].filter((one) => one !== null).sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
      let linked = false;
      if (leaving.length > 0) {
        await withTx(pool, async (tx) => {
          for (const { id, accountId } of leaving) {
            if (config.sso !== null && (await linkOf(tx, accountId, config.sso.issuer)) !== null) linked = true;
            const ended = await endSessions(tx, accountId, { one: id }, "sign_out", req.log);
            if (ended.length > 0) afterCommit(tx, () => req.log.info({ accountId, sessionId: id }, "signed out"));
          }
        });
      }
      clearDevice(req, reply);
      if (linked) return { linked };
      return reply.code(204).send();
    });
  });
}
