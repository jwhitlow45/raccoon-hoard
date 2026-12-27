import type { FastifyInstance } from "fastify";
import { checkDocument } from "#shared/editor/check.ts";
import { SAVE_REQUEST_MAX_BYTES, SaveBodyRequest, type SaveBodyAnswer } from "#shared/editor/save.ts";
import {
  ChangeTypeBody,
  CoverBody,
  MatchBody,
  NewPageBody,
  PAGE_SESSION_HEADER,
  PageListQuery,
  PROPERTIES_REQUEST_MAX_BYTES,
  PropertiesBody,
  type CoverAnswer,
  type LinkedFromAnswer,
  type LinkMap,
  type MatchAnswer,
  type Page,
  type PageListRow,
  type PagePreview,
  type PageProperties,
} from "#shared/pages.ts";
import { HttpError, parseBody, requireBoundSession } from "../auth/http.ts";
import { afterCommit } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { isUuid, withScope } from "../campaigns/scope.ts";
import type { FreeDisk } from "../disk.ts";
import { SHORT_READ } from "../live/holds.ts";
import { isDataError, mayWritePage, saveApplied, saveBody } from "../pages/body.ts";
import { coverWrite, setCover } from "../pages/cover.ts";
import { duplicatePage } from "../pages/duplicate.ts";
import { retryIfLinksMoved } from "../pages/links.ts";
import { changeType, createPage, mayHide, retryIfRoleMoved, setProperties, spendHide, type PageDeps } from "../pages/pages.ts";
import { projectCoverAnswer, projectImages, projectKept, projectLabels, projectLinkedFrom, projectLinks, projectList, projectMatches, projectPage, projectPreview, projectProperties } from "../pages/project.ts";
import { PageWrites } from "../pages/writes.ts";
import { registerAudienceRoutes } from "./audiences.ts";
import type { AuthDeps } from "./deps.ts";
import { actorOf, pageIdOf } from "./pagePaths.ts";
import { withViewer } from "./preview.ts";
import { registerTrashRoutes } from "./trash.ts";

/**
 * Pages (docs/design/m3-pages.md, sections 4, 5.2, 5.3, 5.5, 5.7 to 5.9):
 * a type's list or that of every type together, a new page, one page, a
 * writer's changes to its body, its
 * properties, its type and its cover (docs/design/m4b-covers.md, section
 * 5.1), a copy of a page (docs/design/m4-audiences.md, section 5.6), and
 * the page menu's matches, a page's preview and its Linked from. Every
 * route first checks that the request
 * names the session its cookie does (`409 session_changed`, D-261202-34),
 * then runs in one `withScope()` transaction in campaign
 * scope, reads start with `requireMember()`, and writes with
 * `requireWriter()`, the campaign's lock in shared mode, or `lockWriter()`
 * exclusively for **Delete now**, and the write right read again
 * (server/pages/writer.ts). Every answer that carries
 * page content comes from server/pages/project.ts, under the policies.
 * The reads run through `withViewer()`, so a DM's tab that previews a
 * Player or the party reads them as that viewer, in a transaction begun
 * read only (docs/design/m4-audiences.md, section 5.4), and every write
 * sent with the header meets the global hook's `400 previewing` before it
 * runs. The previewing tab sends its writes without it, and holds them
 * until the preview ends.
 * Logs hold IDs only, once the transaction commits, never a title, name,
 * field, sentence or a match's text (section 9).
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
      return withViewer(pool, actor, req, async (tx) => {
        await requireMember(tx, actor);
        const list = await projectList(tx, actor.campaign, { type: query.type, sort: query.sort, after: query.after?.toLowerCase(), limit: query.limit });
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

    // **Duplicate** (docs/design/m4-audiences.md, section 5.6): a copy on New page's path, against its daily budget and
    // page:writes, which runs once more when a target it read was deleted for good before its row went in.
    r.post("/api/campaigns/:id/pages/:pageId/duplicate", async (req, reply) => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      const page = await retryIfLinksMoved(() =>
        withScope(pool, actor, async (tx) => {
          const copy = await duplicatePage(tx, pageDeps, actor, pageId, req.log);
          afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId: copy.pageId, fromPageId: pageId, accountId: actor.account }, "page duplicated"));
          return readBack(await projectPage(tx, actor.campaign, copy.pageId));
        }),
      );
      return reply.code(201).send({ page });
    });

    // The page menu's matches (section 5.7). The typed text comes in the body, never the URL, so it reaches no
    // proxy's log, and the route writes nothing, so it takes no page:writes.
    r.post("/api/campaigns/:id/pages/match", async (req): Promise<MatchAnswer> => {
      const input = parseBody(MatchBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      return withViewer(pool, actor, req, async (tx) => {
        await requireMember(tx, actor);
        return projectMatches(tx, actor.campaign, input.q, input.types);
      });
    });

    r.get("/api/campaigns/:id/pages/:pageId/preview", async (req): Promise<{ preview: PagePreview }> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      return withViewer(pool, actor, req, async (tx) => {
        await requireMember(tx, actor);
        const preview = await projectPreview(tx, actor.campaign, pageId);
        if (!preview) throw new HttpError(404, "not_found");
        return { preview };
      });
    });

    r.get("/api/campaigns/:id/pages/:pageId/linked-from", async (req): Promise<LinkedFromAnswer> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      return withViewer(pool, actor, req, async (tx) => {
        await requireMember(tx, actor);
        const answer = await projectLinkedFrom(tx, actor.campaign, pageId);
        if (!answer) throw new HttpError(404, "not_found");
        return answer;
      });
    });

    r.get("/api/campaigns/:id/pages/:pageId", async (req): Promise<{ page: Page }> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      return withViewer(pool, actor, req, async (tx) => {
        await requireMember(tx, actor);
        const page = await projectPage(tx, actor.campaign, pageId);
        if (!page) throw new HttpError(404, "not_found");
        return { page };
      });
    });

    // The body save (section 5.5). It takes a larger body than any other
    // route, and checks the document with `checkDocument()` before its
    // transaction, once the session and the write limit have passed, so a
    // request nobody may make costs no check. A DM's document holds its
    // secrets, which the check splits from the public body and checks each
    // on its own (docs/design/m4-audiences.md, section 5.9). A size past a
    // bound answers `400 page_too_big` with the part past it, `secret` or
    // `document`, beside milestone 3's answer for the body (Appendix D).
    // The session binding comes first of all, so a save from a screen
    // another sign-in replaced is refused before anything of it is read
    // (D-261202-34). A save writes no log line.
    r.post("/api/campaigns/:id/pages/:pageId/body", { bodyLimit: SAVE_REQUEST_MAX_BYTES }, async (req): Promise<SaveBodyAnswer> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const input = parseBody(SaveBodyRequest, req.body);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      const checked = checkDocument(input.doc);
      if (!checked.ok) {
        if (checked.problem === "too_big") throw new HttpError(400, "page_too_big", { extra: { bytes: checked.bytes, max: checked.max, ...(checked.part === "body" ? {} : { part: checked.part }) } });
        throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
      }
      const write = () =>
        retryIfLinksMoved(() =>
          withScope(pool, actor, async (tx) => {
            const save = { baseRev: input.baseRev, saveId: input.saveId, body: checked.body, secrets: checked.secrets, newLinks: input.newLinks, deleted: input.deleted };
            const bodyRev = await saveBody(tx, pageDeps, actor, pageId, save);
            // The stored secrets the document left out, which the save kept and the editor then shows again (M4C2-SEC-06).
            const kept = await projectKept(tx, actor.campaign, pageId, checked.secrets.map((s) => s.id));
            return { bodyRev, links: await projectLinks(tx, actor.campaign, pageId), images: await projectImages(tx, actor.campaign, pageId), labels: await projectLabels(tx, actor.campaign, pageId), kept };
          }),
        );
      try {
        // One who may not write the page meets the save's own refusal first, at once and with no hold, so neither its
        // answer nor its time tells whether anyone holds a page hidden from it, and naming a deleted secret takes no
        // hold either (ROOMS-OPUS-5, ROOMS-FABLE-3).
        await withScope(pool, actor, (tx) => mayWritePage(tx, actor, pageId), SHORT_READ);
        // A page a room or a socket holds takes its hold, whose recheck reloads the room from what the save stored and
        // sends each subscription the documents it changed (docs/design/m5-coediting.md, section 6, rule 3). A save
        // that deletes a secret takes it from its readers, so it narrows, and never expires once queued. It holds the
        // page even when nothing holds it, since an open that starts after the ask would otherwise read the secret
        // before the save commits and keep it until the next recheck (D-261225-11).
        if (input.deleted.length === 0 && !deps.holds.live(actor.campaign, pageId)) {
          try {
            return await write();
          } finally {
            // An open that started after the ask may have taken the page or loaded its room before the commit, so the
            // page is rechecked once anything holds it, and holds the old text for a moment, not until the next timed
            // check, whatever the save changed (ROOMS-FABLE-1, D-261225-11). A write that throws asks too, since a
            // COMMIT whose answer was lost may have landed, and after one that rolled back the recheck only reads
            // (ROOMS-OPUS-20, ROOMS-FABLE-13). Such a COMMIT that still runs when the recheck reads is not covered: the
            // old text then stands until the page's next open or the timed check, 60 seconds at most, since following
            // the transaction would give every such save a record of its own (ROOMS-ASTRA-07).
            if (deps.holds.live(actor.campaign, pageId)) deps.holds.recheckSoon(actor.campaign, pageId);
          }
        }
        const narrows = input.deleted.length > 0 ? "others" : null;
        return await deps.holds.run(req, actor.account, { campaigns: [actor.campaign], page: pageId, narrows, record: input }, async () => {
          // The page's room stores first, so a save that changes a document's JSON, which unloads the room, loses no
          // edit the room took, and a save from a revision before that store answers `409 page_changed` with its
          // text kept (section 6, rule 3, D-261225-6). A store refused for room or one that threw goes on to the save
          // all the same, and a save that changes a document's JSON then unloads the room, whose holders of what it
          // held unstored close `busy`. A room with something to store first asks whether this save
          // is already applied, as one sent again after its answer was lost, and then stores nothing, so the save
          // answers its revision as before. A timed store between the save and its resend still gives `409`
          // (STORE-OPUS-8, STORE-FABLE-7, Appendix J).
          await deps.holds.storeRoom(actor.campaign, pageId, () => withScope(pool, actor, (tx) => saveApplied(tx, actor.campaign, pageId, input), SHORT_READ));
          return write();
        });
      } catch (err) {
        // An image the page cannot use answers `400 image_refused` from the save itself (server/pages/images.ts). The
        // check keeps every string storable, so a data error means one
        // got past it. It is the body's fault, so it answers as a refusal,
        // which the editor never sends again (D-261201-99).
        if (isDataError(err)) throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
        throw err;
      }
    });

    r.post("/api/campaigns/:id/pages/:pageId/properties", { bodyLimit: PROPERTIES_REQUEST_MAX_BYTES }, async (req): Promise<{ properties: PageProperties; links: LinkMap; labels?: Record<string, string> }> => {
      const input = parseBody(PropertiesBody, req.body);
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      writes.take(session.sessionId, req.log);
      // A DM's hide spends its slot first, in a transaction of its own, so a hide refused later counts too, and runs
      // again on the hide path when the actor became a DM under the shared lock (M4C3-ASTRA-03).
      return retryIfRoleMoved(async () => {
        const hide = mayHide(input) && (await withScope(pool, actor, (tx) => spendHide(tx, pageDeps, actor, pageId, input, req.log)));
        const write = () =>
          withScope(pool, actor, async (tx) => {
            const done = await setProperties(tx, pageDeps, actor, pageId, input, { hide });
            // An alias's line holds IDs and a count alone, never a name (docs/design/m4-audiences.md, section 9, Appendix E).
            const alias = done.changed ? done.alias : null;
            if (alias?.set === true) afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account, rewritten: alias.rewritten }, "alias set"));
            else if (alias?.set === false) afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account }, "alias removed"));
            return readBack(await projectProperties(tx, actor.campaign, pageId));
          });
        // A write that hides a name holds the campaign (docs/design/m5-coediting.md, section 5.9), after the hide's
        // own read above, which refuses anyone but a DM. Any other properties write changes no one's access.
        return hide ? deps.holds.run(req, actor.account, { campaigns: [actor.campaign], narrows: "others", record: input }, write) : write();
      });
    });

    // A page's cover (docs/design/m4b-covers.md, section 5.1): the path's IDs, then the body, then the write, against
    // page:writes as every route that writes a page. A change logs the image's ID alone, null when removed, never its
    // point or its description, and a write that changed nothing logs nothing.
    r.post("/api/campaigns/:id/pages/:pageId/cover", async (req): Promise<CoverAnswer> => {
      const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
      const actor = actorOf(session.accountId, req);
      const pageId = pageIdOf(req);
      const input = parseBody(CoverBody, req.body);
      writes.take(session.sessionId, req.log);
      const cover = input.cover === null ? null : coverWrite(input.cover);
      return withScope(pool, actor, async (tx) => {
        const changed = await setCover(tx, pageDeps, actor, pageId, cover, input.sawAlias ?? false);
        if (changed) afterCommit(tx, () => req.log.info({ campaignId: actor.campaign, pageId, accountId: actor.account, imageId: cover?.image ?? null }, "page cover changed"));
        return readBack(await projectCoverAnswer(tx, actor.campaign, pageId));
      });
    });

    r.post("/api/campaigns/:id/pages/:pageId/type", async (req): Promise<{ properties: PageProperties; links: LinkMap; labels?: Record<string, string>; dropped: string[] }> => {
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

  // Delete page, Restore, the trash and Delete now, which count against the same page:writes.
  await registerTrashRoutes(app, deps, { writes });
  // Sharing a page and hiding it again, against the same page:writes, and its history (docs/design/m4-audiences.md).
  await registerAudienceRoutes(app, deps, { writes, pageDeps });
}

/** A page this transaction just wrote, read back through the projection, which its writer can read. */
function readBack<T>(answer: T | null): T {
  if (answer === null) throw new Error("a page written in this transaction was not readable to its writer");
  return answer;
}
