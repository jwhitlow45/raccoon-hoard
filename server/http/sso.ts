import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import { randomToken } from "#core/server/tokens.ts";
import { SSO_RETURNED, SsoAnswerBody, SsoFinishBody, SsoStartBody, type SsoAnswered, type SsoFinished } from "#shared/accounts.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { budgetSpent, limitIp, limitKey, SIGNIN_OK, SSO_FINISH, SSO_FINISH_BURST, SSO_START } from "../auth/budgets.ts";
import { enforce, HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { withTx } from "../auth/tx.ts";
import { labelOf, shownAddress, suggestedName, verifiedAddress } from "../sso/identities.ts";
import { OidcRefused, sameText, type OidcClient, type OidcReason } from "../sso/oidc.ts";
import { setProofCookie } from "../sso/proofs.ts";
import { askAbout, beginTrip, readQuestion, setTripCookie, takeTrip, tripSecrets, tripToken, useQuestion, type ConfirmTrip, type LinkTrip } from "../sso/trips.ts";
import type { AuthDeps } from "./deps.ts";
import { ssoAccounts } from "./ssoAccounts.ts";
import { expired, ssoLinks } from "./ssoLinks.ts";

/**
 * Single sign-on's routes (docs/design/sso.md, sections 3 and 4). A trip
 * starts here, comes back through the callback, which only hands what the
 * provider sent to the page at `/sso`, and ends in the finish, on a request
 * from the app's own page. An identity nobody here is linked to binds
 * nothing by itself: the page asks its person, and the answer acts.
 *
 * No answer here clears the trip's cookie. Once the trip is used the token
 * signs nobody in, and a late answer to an old tab would otherwise take the
 * cookie of a newer tab's trip. Until its 10 minutes end a sign-out finds
 * the session the trip made by it, and clears both (account.ts).
 *
 * Registered only on a server with a provider, so without one each path
 * answers `404 not_found` as any other unknown one.
 */
export async function registerSsoRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { pool, config, sessions, limits, sso } = deps;
  const settings = config.sso;
  if (sso === null || settings === null) return;
  const accounts = ssoAccounts(deps);
  const links = ssoLinks(deps, settings.issuer);
  await links.register(app);

  /** Takes one of the address's starts, or `429` with none left. */
  async function takeStart(req: FastifyRequest): Promise<void> {
    enforce(await withTx(pool, (tx) => limits.reserve(tx, limitKey.ssoStart(limitIp(req, config)), SSO_START.seconds, SSO_START.limit)), "sso:start", req.log);
  }

  /** The trip a start asks for, once nothing here refuses it. */
  async function tripFor(req: FastifyRequest, body: z.infer<typeof SsoStartBody>): Promise<LinkTrip | ConfirmTrip | { kind: "sign_in" }> {
    if (body.kind === "link" || body.kind === "confirm") {
      // Before the budget, so a tab left open under another sign-in takes none of it, and hears that it must stop even when it is spent.
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      await takeStart(req);
      return body.kind === "link" ? links.toLink(req, session, body.password) : links.toConfirm(session, body.change);
    }
    await takeStart(req);
    // Read and not taken, so nobody is sent to the provider for a sign-in the finish would refuse.
    enforce(await budgetSpent(limits, limitKey.signinOk(limitIp(req, config)), SIGNIN_OK), "signin:ok", req.log);
    return { kind: "sign_in" };
  }

  await app.register(async (r) => {
    r.post("/api/sso/start", async (req, reply): Promise<{ url: string }> => {
      const body = parseBody(SsoStartBody, req.body);
      const trip = await tripFor(req, body);
      const token = randomToken();
      let url: string;
      try {
        url = await sso.authorizationUrl(tripSecrets(token), asks(body));
      } catch (err) {
        if (!(err instanceof OidcRefused)) throw err;
        logRefused(req.log, err);
        throw new HttpError(503, "sso_unavailable");
      }
      await (trip.kind === "sign_in" ? beginTrip(pool, token, trip) : links.begin(token, trip));
      setTripCookie(reply, config, token);
      return { url };
    });

    // It reads no cookie and no row and asks the provider nothing, so a link to it that somebody made does nothing.
    // The fragment never leaves the browser, and the page takes it out of the address (D-261223-501).
    r.get("/api/sso/callback", async (req, reply) => {
      const query = req.query as Record<string, unknown>;
      const handed = new URLSearchParams();
      for (const [name, max] of Object.entries(SSO_RETURNED)) {
        const value = query[name];
        // Anything longer than a provider sends is left out, and the finish answers as if it never came.
        if (typeof value === "string" && value.length <= max) handed.set(name, value);
      }
      return reply.redirect(`/sso#${handed.toString()}`, 303);
    });

    r.post("/api/sso/finish", async (req, reply): Promise<SsoFinished> => {
      const { state, ...answer } = parseBody(SsoFinishBody, req.body);
      const ip = limitIp(req, config);
      await withTx(pool, async (tx) => {
        enforce(await limits.reserve(tx, limitKey.ssoFinishBurst(ip), SSO_FINISH_BURST.seconds, SSO_FINISH_BURST.limit), "sso:finish:burst", req.log);
        enforce(await limits.reserve(tx, limitKey.ssoFinish(ip), SSO_FINISH.seconds, SSO_FINISH.limit), "sso:finish", req.log);
      });

      const token = tripToken(req, config);
      if (token === null) throw expired();
      const secrets = tripSecrets(token);
      // Before anything else of the return is read, so somebody's link to the callback ends no trip under way.
      if (!sameText(state, secrets.state)) throw expired();
      const taken = await withTx(pool, async (tx) => {
        const taken = await takeTrip(tx, token);
        // Read before the trip counts as taken, so a sign-in the budget refuses spends neither it nor the provider's code.
        if (taken?.live && taken.trip.kind === "sign_in") enforce(await budgetSpent(limits, limitKey.signinOk(ip), SIGNIN_OK, tx), "signin:ok", req.log);
        return taken;
      });
      if (taken === null || !taken.live) throw expired();
      const { trip } = taken;

      if (trip.kind === "link") {
        await links.sameSession(req, trip);
        const person = await ended(req.log, sso.finish(answer, secrets));
        const profile = await ended(req.log, person.profile());
        const label = labelOf(profile, person.subject);
        await links.ask(token, trip, { issuer: person.issuer, subject: person.subject, label, email: null });
        return { kind: "ask_link", label, email: shownAddress(profile) };
      }

      if (trip.kind === "confirm") {
        await links.sameSession(req, trip);
        const person = await ended(req.log, sso.finish(answer, secrets, { freshSince: taken.begunAt.getTime() }));
        setProofCookie(reply, config, await links.confirm(req, token, trip, person));
        return { kind: "confirm", change: trip.change };
      }

      const person = await ended(req.log, sso.finish(answer, secrets));
      const who = { issuer: person.issuer, subject: person.subject };
      const account = await accounts.signIn(req, reply, token, who);
      if (account) return { kind: "sign_in", account };

      const profile = await ended(req.log, person.profile());
      const [label, email] = [labelOf(profile, who.subject), verifiedAddress(profile)];
      if (!(await askAbout(pool, token, { ...who, label, email }))) throw expired();
      return { kind: "ask_new", label, name: suggestedName(profile), email };
    });

    r.post("/api/sso/answer", async (req, reply): Promise<SsoAnswered> => {
      const body = parseBody(SsoAnswerBody, req.body);
      const token = tripToken(req, config);
      // An older tab's page holds another trip's `state`, so its answer never lands on the question a newer tab asks.
      if (token === null || !sameText(body.state, tripSecrets(token).state)) throw expired();
      // Whether a question was there or not: it is gone either way, and a second Cancel has nothing to repair. It does not
      // say that nothing was made, since a yes in another tab may have come first.
      if (body.answer === "cancel") {
        await useQuestion(pool, token);
        return reply.code(204).send();
      }
      const question = await readQuestion(pool, token);
      // One asked before the owner changed the provider names a person of the old one.
      if (question === null || question.who.issuer !== settings.issuer) throw expired();
      const { trip, who } = question;
      // The row's own kind says what an answer may do, never the body, or a stolen session could link its thief with no
      // password asked.
      if (trip.kind === "link" && body.answer === "link") {
        await links.link(req, token, trip, who);
        return { kind: "link" };
      }
      if (trip.kind === "sign_in" && body.answer === "new") return accounts.make(req, reply, token, who, body);
      throw expired();
    });
  });
}

/** What each kind of trip asks the provider for beside the person: a new sign-in for a link, one it proves for a confirm, and a choice of account for a person who wants another. */
function asks(body: z.output<typeof SsoStartBody>): Parameters<OidcClient["authorizationUrl"]>[1] {
  if (body.kind === "link") return { fresh: "asked" };
  if (body.kind === "confirm") return { fresh: "proven" };
  return body.another ? { fresh: "asked", choose: true } : {};
}

/** A sign-in the provider answered for with one too old to prove who is there now, or with none it gives the time of. */
const NOT_FRESH: ReadonlySet<OidcReason> = new Set(["no_auth_time", "stale_auth_time", "future_auth_time"]);

/** What the provider answered, or its refusal as the page's code, with a line in the log. */
async function ended<T>(log: Pick<FastifyBaseLogger, "info" | "warn">, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (!(err instanceof OidcRefused)) throw err;
    logRefused(log, err);
    if (NOT_FRESH.has(err.reason)) throw new HttpError(403, "sso_not_fresh");
    throw new HttpError(400, err.reason === "cancelled" ? "sso_cancelled" : "sso_failed");
  }
}

/**
 * One line for a trip the provider or its answer ended, by a reason from a
 * fixed list (section 8). The hosts the settings do not name and another
 * spelling of the issuer are what the owner needs to put it right, so those
 * two are the only texts of the provider's that reach a line. The error
 * under it says whether the proxy refused, a name did not resolve or time
 * ran out, by its code, else its name: its message can repeat a header, and
 * so an access token. A person who said no is nobody's failure.
 */
function logRefused(log: Pick<FastifyBaseLogger, "info" | "warn">, { reason, hosts, providerIssuer, cause }: OidcRefused): void {
  if (reason === "cancelled") {
    log.info({ reason }, "sso failed");
    return;
  }
  log.warn({ reason, ...(hosts.length === 0 ? {} : { hosts }), ...(providerIssuer === null ? {} : { providerIssuer }), ...(cause instanceof Error ? { cause: codeOf(cause) } : {}) }, "sso failed");
}

function codeOf(cause: Error): string {
  const { code } = cause as NodeJS.ErrnoException;
  // A DOMException, such as a timeout's, has a number there.
  return typeof code === "string" ? code : cause.name;
}
