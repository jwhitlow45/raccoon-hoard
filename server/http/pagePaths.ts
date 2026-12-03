import type { FastifyRequest } from "fastify";
import { HttpError } from "../auth/http.ts";
import { isUuid } from "../campaigns/scope.ts";

/** The actor of a route under `/api/campaigns/:id`: the account asking and the campaign its path names. */
export type Actor = { account: string; campaign: string };

/** The actor of a route under `/api/campaigns/:id`, from the session's account and the path. */
export function actorOf(accountId: string, req: FastifyRequest): Actor {
  return { account: accountId, campaign: (req.params as { id: string }).id };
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
