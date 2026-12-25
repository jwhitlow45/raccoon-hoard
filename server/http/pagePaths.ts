import type { FastifyRequest } from "fastify";
import { HttpError } from "../auth/http.ts";
import { isUuid } from "../campaigns/scope.ts";

/** The actor of a route under `/api/campaigns/:id`: the account asking and the campaign its path names. */
export type Actor = { account: string; campaign: string };

/**
 * The actor of a route under `/api/campaigns/:id`, from the session's
 * account and the path, its campaign in lower case. The policies read a
 * UUID in any case, and the live executors, rechecks and seats are keyed
 * by one spelling, so an address in capitals must reach the campaign's own
 * (server/live/keys.ts). One that is no UUID still answers `404` at its
 * first statement.
 */
export function actorOf(accountId: string, req: FastifyRequest): Actor {
  return { account: accountId, campaign: idParam((req.params as { id: string }).id) };
}

/** A path's ID in the one spelling the live maps key by. */
export function idParam(id: string): string {
  return id.toLowerCase();
}

/**
 * The page a path names, in the form the policies compare. One that is no
 * UUID answers `404 not_found` before any statement, as a missing page,
 * another campaign's and one the actor cannot read do
 * (docs/design/m3-pages.md, section 2, Requests).
 */
export function pageIdOf(req: FastifyRequest): string {
  const param = (req.params as { pageId: string }).pageId;
  if (!isUuid(param)) throw new HttpError(404, "not_found");
  return param.toLowerCase();
}
