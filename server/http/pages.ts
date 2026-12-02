import type { FastifyInstance, FastifyRequest } from "fastify";
import { BODY_MAX_BYTES, checkBody } from "#shared/editor/check.ts";
import { SAVE_REQUEST_MAX_BYTES, SaveBodyRequest, type SaveBodyAnswer } from "#shared/editor/save.ts";
import { ChangeTypeBody, NewPageBody, PAGE_SESSION_HEADER, PageListQuery, PropertiesBody, type LinkMap, type Page, type PageListRow, type PageProperties } from "#shared/pages.ts";
import { HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { isUuid, withScope } from "../campaigns/scope.ts";
import type { FreeDisk } from "../disk.ts";
import { isDataError, saveBody } from "../pages/body.ts";
import { changeType, createPage, retryIfRoleMoved, setProperties, type PageDeps } from "../pages/pages.ts";
import { projectLinks, projectList, projectPage, projectProperties } from "../pages/project.ts";
import { PageWrites } from "../pages/writes.ts";
import type { AuthDeps } from "./deps.ts";

type Actor = { account: string; campaign: string };

/** The actor of a route under `/api/campaigns/:id`: the account asking and the campaign its path names. */
function actorOf(accountId: string, req: FastifyRequest): Actor {
  return { account: accountId, campaign: (req.params as { id: string }).id };
}

/**
 * The page a path names, in the form the policies compare. One that is no
 * UUID answers `404 not_found` before any statement, as a missing page,
 * another campaign's and one the actor cannot read do (section 2, Requests).
 */
function pageIdOf(req: FastifyRequest): string {
  const param = (req.params as { pageId: string }).pageId;
  if (!isUuid(param)) throw new HttpError(404, "not_found");
  return param.toLowerCase();
}

/**
 * Pages (docs/design/m3-pages.md, sections 4, 5.2, 5.3, 5.5 and 5.9): a
 * type's list, a new page, one page, and a writer's changes to its body,
 * its properties and its type. Every route first checks that the request
 * names the session its cookie does (`409 session_changed`, D-261202-34),
 * then runs in one `withScope()` transaction in campaign
 * scope, reads start with `requireMember()`, and writes with
 * `requireWriter()`, the campaign's lock in shared mode and the write
 * right read again (server/pages/writer.ts). Every answer that carries
 * page content comes from server/pages/project.ts, under the policies.
 * Logs hold IDs only, once the transaction commits, never a title, name or
 * field (section 9).
 */
export async function registerPageRoutes(app: FastifyInstance, deps: AuthDeps, opts: { disk: FreeDisk }): Promise<void> {
  const { pool, sessions } = deps;
  const pageDeps: PageDeps = { limits: deps.limits, config: deps.config, disk: opts.disk };
  const writes = new PageWrites();

  await app.register(async (r) => {
    r.get("/api/campaigns/:id/pages", async (req): Promise<{ pages: PageListRow[]; after: string | null }> => {
      const query = parseBody(PageListQuery, req.query);
      if (query.after !== undefined && !isUuid(query.after)) throw new HttpError(400, "invalid_body", { extra: { field: "after" } });
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor);
        const list = await projectList(tx, actor.campaign, { type: query.type, sort: query.sort, after: query.after?.toLowerCase() });
        // A cursor the actor cannot read answers as a missing one, so it says nothing about which pages exist.
        if (list === "no_cursor") throw new HttpError(400, "invalid_body", { extra: { field: "after" } });
        return list;
      });
    });

    r.post("/api/campaigns/:id/pages", async (req, reply) => {
      const input = parseBody(NewPageBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const page = await retryIfRoleMoved(() =>
        withScope(pool, actor, async (tx) => {
          const { pageId } = await createPage(tx, pageDeps, actor, input, req.log);
          afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account, type: input.type }, "page created"));
          return readBack(await projectPage(tx, actor.campaign, pageId));
        }),
      );
      return reply.code(201).send({ page });
    });

    r.get("/api/campaigns/:id/pages/:pageId", async (req): Promise<{ page: Page }> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      return withScope(pool, actor, async (tx) => {
        await requireMember(tx, actor);
        const page = await projectPage(tx, actor.campaign, pageId);
        if (!page) throw new HttpError(404, "not_found");
        return { page };
      });
    });

    // The body save (section 5.5). It takes a larger body than any other
    // route, and checks the document with `checkBody()` before its
    // transaction, once the session and the write limit have passed, so a
    // request nobody may make costs no check. The session binding comes
    // first of all, so a save from a screen another sign-in replaced is
    // refused before anything of it is read (D-261202-34). A save writes no
    // log line.
    r.post("/api/campaigns/:id/pages/:pageId/body", { bodyLimit: SAVE_REQUEST_MAX_BYTES }, async (req): Promise<SaveBodyAnswer> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const input = parseBody(SaveBodyRequest, req.body);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      const checked = checkBody(input.doc);
      if (!checked.ok) {
        if (checked.problem === "too_big") throw new HttpError(400, "page_too_big", { extra: { bytes: checked.bytes, max: BODY_MAX_BYTES } });
        throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
      }
      try {
        return await withScope(pool, actor, async (tx) => {
          const bodyRev = await saveBody(tx, pageDeps, actor, pageId, { baseRev: input.baseRev, saveId: input.saveId, doc: checked.doc });
          return { bodyRev, links: await projectLinks(tx, actor.campaign, pageId) };
        });
      } catch (err) {
        // The check keeps every string storable, so a data error means one
        // got past it. It is the body's fault, so it answers as a refusal,
        // which the editor never sends again (D-261201-99).
        if (isDataError(err)) throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
        throw err;
      }
    });

    r.post("/api/campaigns/:id/pages/:pageId/properties", async (req): Promise<{ properties: PageProperties; links: LinkMap }> => {
      const input = parseBody(PropertiesBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      return withScope(pool, actor, async (tx) => {
        await setProperties(tx, pageDeps, actor, pageId, input);
        return readBack(await projectProperties(tx, actor.campaign, pageId));
      });
    });

    r.post("/api/campaigns/:id/pages/:pageId/type", async (req): Promise<{ properties: PageProperties; links: LinkMap; dropped: string[] }> => {
      const { type } = parseBody(ChangeTypeBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      return withScope(pool, actor, async (tx) => {
        const changed = await changeType(tx, pageDeps, actor, pageId, type);
        if (changed) afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account, type, from: changed.from }, "page type changed"));
        return { ...readBack(await projectProperties(tx, actor.campaign, pageId)), dropped: changed?.dropped ?? [] };
      });
    });
  });
}

/** A page this transaction just wrote, read back through the projection, which its writer can read. */
function readBack<T>(answer: T | null): T {
  if (answer === null) throw new Error("a page written in this transaction was not readable to its writer");
  return answer;
}
