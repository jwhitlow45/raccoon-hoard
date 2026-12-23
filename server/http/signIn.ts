import type { FastifyInstance } from "fastify";
import { randomToken } from "#core/server/tokens.ts";
import { SignInBody, type Account, type ServerConfig } from "#shared/accounts.ts";
import { credentialsByEmail, readAccount } from "../accounts/account.ts";
import { effectiveSignupMode, storedSignupMode } from "../accounts/signupMode.ts";
import { addressHmac } from "../auth/addressKey.ts";
import { budgetSpent, limitIp, limitKey, SIGNIN_CHALLENGE, SIGNIN_OK, SIGNIN_TRY } from "../auth/budgets.ts";
import { enforce, HttpError, parseBody } from "../auth/http.ts";
import { hashPassword, verifyPassword } from "../auth/passwords.ts";
import { requireSolvedCheck, turnstileEnabled, turnstileRemoteIp } from "../auth/turnstile.ts";
import { withTx } from "../auth/tx.ts";
import type { AuthDeps } from "./deps.ts";

/**
 * What every page reads first, and sign-in (docs/design/m1-accounts.md,
 * sections 3, 4.3 and 4.8). The routes open their own scope, as
 * RaccoonVTT's route modules do, so CodeQL's rate limiting check can
 * follow them to the request limiter.
 */

/** Thrown inside the success transaction, so a sign-in whose epoch moved rolls back the slot it took. */
class EpochMoved extends Error {}

export async function registerSignInRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, hasher, limits, addressKey } = deps;
  // An address with no account is verified against this, so it costs the
  // same one argon2id verify as a wrong password (section 4.8). Made at
  // boot from a password nobody knows, so it never matches.
  const unknownHash = await hashPassword(hasher, randomToken());

  await app.register(async (r) => {
    r.get("/api/config", async (): Promise<ServerConfig> => {
      // Read on each request, since the admin command sets the mode while the server runs.
      const signup = effectiveSignupMode(await storedSignupMode(pool), deps.email);
      // The site key is public by design: the page needs it to show the check.
      return { signup, email: deps.email, turnstileSiteKey: turnstileEnabled(config) ? (config.TURNSTILE_SITE_KEY ?? null) : null, imageFetch: config.IMAGE_FETCH === "1", sso: config.sso === null ? null : { name: config.sso.name, newAccounts: config.sso.autoCreate && signup !== "closed" }, passwordLogin: config.passwordLogin };
    });

    r.post("/api/sign-in", async (req, reply): Promise<{ account: Account }> => {
      if (!config.passwordLogin) throw new HttpError(403, "password_login_off");
      const { email, password, turnstileToken } = parseBody(SignInBody, req.body);
      const ip = limitIp(req, config);
      const typed = limitKey.signinAddr(addressHmac(addressKey, email));

      // Every attempt takes a slot, whatever its result, before anything
      // reads the account. Then the failure delay, and the success budget
      // read now so a sign-in it would refuse never costs a hash.
      enforce(await withTx(pool, (tx) => limits.reserve(tx, limitKey.signinTry(ip), SIGNIN_TRY.seconds, SIGNIN_TRY.limit)), "signin:try", req.log);
      enforce(await limits.growingDelay(limitKey.signinIp(ip)), "signin:ip", req.log);
      enforce(await budgetSpent(limits, limitKey.signinOk(ip), SIGNIN_OK), "signin:ok", req.log);

      // A typed address with 10 or more failures in the last hour, from
      // every client address, needs a solved check for each sign-in to it
      // (section 6). Before the lookup, so an address with no account is
      // asked the same, and before the hash, so a challenged guess never
      // takes a place in the queue. It is a challenge, never a refusal, so
      // the right password and a solved check always get through.
      if (turnstileEnabled(config) && (await limits.window(typed, SIGNIN_CHALLENGE.seconds)).n >= SIGNIN_CHALLENGE.limit) {
        try {
          await requireSolvedCheck(config, deps.strict, turnstileToken, turnstileRemoteIp(req, config), req.log);
        } catch (err) {
          if (err instanceof HttpError) req.log.info({ reason: "challenge_failed" }, "sign-in failed");
          throw err;
        }
      }

      // One query and one verify whether or not the address has an account,
      // so neither the statements nor the time tell the two apart. The
      // epoch is read with the hash, outside any transaction (section 4.9,
      // rule 1), and the session below is written only if it still holds.
      const found = await credentialsByEmail(pool, email);
      const matches = await verifyPassword(hasher, found?.passwordHash ?? unknownHash, password);
      // An account with no password is refused whatever was typed, also the text the stand-in hash was made of.
      if (!found || found.passwordHash === null || !matches) {
        await limits.record(pool, [limitKey.signinIp(ip), typed]);
        const reason = found?.passwordHash === null ? "no_password" : "wrong_password";
        req.log.info(found ? { accountId: found.id, reason } : { reason: "no_account" }, "sign-in failed");
        throw new HttpError(401, "wrong_sign_in");
      }

      let signedIn;
      try {
        signedIn = await withTx(pool, async (tx) => {
          enforce(await limits.reserve(tx, limitKey.signinOk(ip), SIGNIN_OK.seconds, SIGNIN_OK.limit), "signin:ok", req.log);
          // Null when a password change, reset or email change committed
          // during the verify, or the account was deleted meanwhile.
          const session = await sessions.startSession(tx, req, found.id, found.authEpoch);
          const account = session ? await readAccount(tx, found.id, deps.email) : null;
          if (!session || !account) throw new EpochMoved();
          return { session, account };
        });
      } catch (err) {
        if (!(err instanceof EpochMoved)) throw err;
        req.log.info({ accountId: found.id, reason: "epoch_moved" }, "sign-in failed");
        throw new HttpError(401, "wrong_sign_in");
      }
      sessions.setCookie(reply, signedIn.session.token);
      req.log.info({ accountId: found.id, sessionId: signedIn.session.id, method: "password" }, "signed in");
      return { account: signedIn.account };
    });
  });
}
