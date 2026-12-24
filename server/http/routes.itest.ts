import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { keysOf, withRoutes } from "../fixtures/routes.ts";
import { TWIN_ROUTES } from "../fixtures/twins.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { deadPool, testConfig } from "../testing.ts";
import { PREVIEW_ROUTES } from "./preview.ts";
import { ROUTE_HOLDS } from "./holds.ts";

/**
 * The route catalog (docs/design/m4-audiences.md, section 12's Route
 * catalog row, OPUS-21): every route Fastify registers, read from the
 * built app, is in the twin test's catalog (server/fixtures/twins.ts's
 * `TWIN_ROUTES`, which server/http/twins.prop.itest.ts calls for every
 * viewer) or on the list below of routes that carry no page content, each
 * with its reason, or is a file of the client's build. A route added
 * anywhere then fails here until it is placed, and an entry whose route is
 * gone fails too. The app is built with email and without, since some
 * routes exist only on one, and with a small build of files.
 *
 * The preview's header (docs/design/m4-audiences.md, sections 4 and 5.4,
 * OPUS-13) reaches only the routes of server/http/preview.ts's
 * `PREVIEW_ROUTES`, each one in the twin catalog, where the twin test
 * calls it under a preview, and every other route the app registers, a
 * route added anywhere included, answers it `400 previewing` before it runs.
 *
 * Every route that changes data, every method but GET and HEAD, declares
 * its hold on the campaign's executor in server/http/holds.ts's
 * `ROUTE_HOLDS`, or why it needs none (docs/design/m5-coediting.md,
 * section 5.9). One that declares nothing fails here, so a new write can
 * never narrow access outside a hold unnoticed.
 *
 * The routes come from the app as it registers them
 * (server/fixtures/routes.ts), so the list is what the app holds and not
 * what a test expects it to.
 */

/** A GET route and the HEAD route Fastify adds beside it, for the same reason. */
const read = (route: string, why: string): Array<[string, string]> => [
  [`GET ${route}`, why],
  [`HEAD ${route}`, why],
];

const ACCOUNT = "the account's own record, never a campaign's";
const SESSIONS = "the account's own sessions";
const SIGN_IN = "signing in or up, before any campaign is read";
const EMAIL = "an email link's own state, before any campaign is read";
const CAMPAIGN = "a DM's change to the campaign itself, answered with the campaign's name, state and member count, or 204";
const MEMBERS =
  "members by display name and role, and a DM's held seats, which come from departure rows alone (docs/design/m3-pages.md, section 5.11). A leave, removal or role change takes reader lists and only-me pages as Appendix I says, which the Members row checks, and answers 204, the member, or a refusal decided on membership alone";
const SSO = "a trip to the sign-in provider, by its own cookie, and the account or the person at the provider it ends on";
const INVITES = "a campaign's invites, read and made by its DMs, or redeemed by their holder, naming the campaign and a role";

/**
 * Every route that carries no page content, with why. A route here answers
 * nothing a page row decides, so the twin test need not call it, though it
 * reads a few of the GETs for each viewer to check that none holds a
 * canary.
 */
const NO_PAGE_CONTENT = new Map<string, string>([
  ...read("/healthz", "the database's state, never a row"),
  ...read("/api/config", "the server's settings, which the sign-in screens read"),
  ...read("/api/account", ACCOUNT),
  ["POST /api/account/name", ACCOUNT],
  ["POST /api/account/look", ACCOUNT],
  ["POST /api/account/password", ACCOUNT],
  ["POST /api/account/email", ACCOUNT],
  ["DELETE /api/account", `${ACCOUNT}. Deleting it takes its only-me pages and answers 204, or 409 only_dm naming the campaigns it alone runs`],
  ["DELETE /api/session", SESSIONS],
  ...read("/api/sessions", SESSIONS),
  ["DELETE /api/sessions/:id", SESSIONS],
  ["POST /api/sessions/sign-out-others", SESSIONS],
  ["POST /api/sign-in", SIGN_IN],
  ["POST /api/sign-up", SIGN_IN],
  ["POST /api/sign-up/finish", SIGN_IN],
  ["POST /api/sign-up/invite", SIGN_IN],
  ["POST /api/sign-up-invites/check", SIGN_IN],
  ["POST /api/sso/start", SSO],
  ...read("/api/sso/callback", `${SSO}. It reads no row and hands what the provider sent to the page`),
  ["POST /api/sso/finish", SSO],
  ["POST /api/sso/answer", SSO],
  ...read("/api/account/sso", ACCOUNT),
  ["DELETE /api/account/sso", ACCOUNT],
  ["POST /api/email-links/check", EMAIL],
  ["POST /api/password/reset", EMAIL],
  ["POST /api/password/forgot", EMAIL],
  ["POST /api/email/confirm", EMAIL],
  ["POST /api/email/confirm/send", EMAIL],
  ...read("/api/campaigns", "the account's campaigns by name and role, read in account scope, where no page is"),
  ["POST /api/campaigns", "a new campaign, which holds no page yet"],
  ["POST /api/campaigns/:id/name", CAMPAIGN],
  ["POST /api/campaigns/:id/archive", CAMPAIGN],
  ["POST /api/campaigns/:id/reopen", CAMPAIGN],
  ["DELETE /api/campaigns/:id", `${CAMPAIGN}. Deleting it takes its pages with it, after the typed name matches`],
  ...read("/api/campaigns/:id/members", MEMBERS),
  ["POST /api/campaigns/:id/members/:accountId/role", MEMBERS],
  ["DELETE /api/campaigns/:id/members/:accountId", MEMBERS],
  ["POST /api/campaigns/:id/leave", MEMBERS],
  ["DELETE /api/campaigns/:id/held-seats/:departureId", `${MEMBERS}. Freeing a seat answers 204 whatever it found (server/http/seats.itest.ts)`],
  ...read("/api/campaigns/:id/invites", INVITES),
  ["POST /api/campaigns/:id/invites", INVITES],
  ["POST /api/campaigns/:id/invites/email", INVITES],
  ["POST /api/campaigns/:id/invites/:inviteId/code", INVITES],
  ["DELETE /api/campaigns/:id/invites/:inviteId", INVITES],
  ["POST /api/campaign-invites/check", INVITES],
  ["POST /api/campaign-invites/join", INVITES],
  // The live socket (docs/design/m5-coediting.md, section 4): in milestone 5a's first commit its messages are the socket's own, `welcome` and `pong`, and the socket twins take it over with the pages it opens.
  ...read("/api/campaigns/:id/live", "the live socket's upgrade, whose messages in this commit are welcome, with the account's own name, and pong, and which answers a refusal before any upgrade"),
]);

type Registered = { key: string; staticFile: boolean };

/**
 * Every route an app holds, as `METHOD /path`, with whether it is one of
 * the build's files, which server/http/static.ts marks. `extra` runs on the
 * new app before anything else, as a route added by any module would.
 */
async function registeredRoutes(build: () => Promise<FastifyInstance>, extra?: (app: FastifyInstance) => void): Promise<Registered[]> {
  const { app, routes } = await withRoutes(build, extra);
  // The static files' mark is set by a later onRoute hook on the same options, so it is read once the app is ready.
  await app.ready();
  await app.close();
  return routes.flatMap((r) => (Array.isArray(r.method) ? r.method : [r.method]).map((m) => ({ key: `${m} ${r.url}`, staticFile: r.config?.staticFile === true })));
}

/** Routes in neither list, and not a file of the build. */
function unplaced(routes: readonly Registered[]): string[] {
  const twins = new Set<string>(TWIN_ROUTES);
  return [...new Set(routes.filter((r) => !r.staticFile && !twins.has(r.key) && !NO_PAGE_CONTENT.has(r.key)).map((r) => r.key))].sort();
}

/** Routes that change data, every method but GET and HEAD, and declare no hold in `ROUTE_HOLDS`. */
function undeclared(routes: readonly Registered[]): string[] {
  return [...new Set(routes.filter((r) => !r.staticFile && !/^(GET|HEAD) /.test(r.key) && !ROUTE_HOLDS.has(r.key)).map((r) => r.key))].sort();
}

let dist: string;
const builds = {
  plain: () => buildApp({ config: testConfig(), pool: deadPool(), dist }),
  email: () => buildApp({ config: testConfig({ DEV_MAIL_DIR: "unused-with-a-test-transport", PUBLIC_ORIGIN: "https://hoard.example.com" }), pool: deadPool(), dist, transport: new FakeTransport() }),
  sso: () => buildApp({ config: testConfig({ OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "hoard" }), pool: deadPool(), dist }),
};
/** Every route of every kind of server, since some are only there with email or with a sign-in provider. One after another, since each listens for its own app. */
async function everyRoute(): Promise<Registered[]> {
  const found: Registered[] = [];
  for (const build of Object.values(builds)) found.push(...(await registeredRoutes(build)));
  return found;
}

before(() => {
  dist = mkdtempSync(path.join(tmpdir(), "hoard-routes-"));
  mkdirSync(path.join(dist, "assets"));
  mkdirSync(path.join(dist, "fonts"));
  writeFileSync(path.join(dist, "index.html"), "<!doctype html>");
  writeFileSync(path.join(dist, "assets", "index-AbCdEf12.js"), "");
  writeFileSync(path.join(dist, "fonts", "InterVariable-0123abcd.woff2"), "");
});

after(() => {
  rmSync(dist, { recursive: true, force: true });
});

describe("the route catalog", () => {
  test("every route the app registers, with email or a sign-in provider and without, is in the twin catalog, carries no page content with its reason, or is a file of the build", async () => {
    const routes = await everyRoute();
    assert.deepEqual(unplaced(routes), []);
    for (const [key, why] of NO_PAGE_CONTENT) assert.ok(why.length > 20, `${key} has its reason`);
    const files = routes.filter((r) => r.staticFile);
    assert.ok(files.length >= 6, "the build's files are found by their mark");
    for (const r of files) assert.match(r.key, /^(GET|HEAD) \/(index\.html|assets\/|fonts\/|$)/, `${r.key} is a file of the build`);
  });

  test("every entry names a route the app registers, and none is on both lists", async () => {
    const keys = new Set((await everyRoute()).map((r) => r.key));
    for (const key of [...TWIN_ROUTES, ...NO_PAGE_CONTENT.keys()]) assert.ok(keys.has(key), `${key} is registered`);
    for (const key of TWIN_ROUTES) assert.ok(!NO_PAGE_CONTENT.has(key), `${key} is on one list`);
  });

  test("every route that changes data, with email or a sign-in provider and without, declares its hold or why it needs none, and every declaration names such a route (D-261222-146)", async () => {
    const routes = await everyRoute();
    assert.deepEqual(undeclared(routes), []);
    const keys = new Set(routes.map((r) => r.key));
    for (const [key, decl] of ROUTE_HOLDS) {
      assert.ok(keys.has(key), `${key} is registered`);
      assert.doesNotMatch(key, /^(GET|HEAD) /, `${key} changes data`);
      if (decl.hold === "none") assert.ok(decl.why.length > 20, `${key} says why it holds nothing`);
    }
  });

  test("a route that changes data, added anywhere, fails until it declares its hold, and a read needs none", async () => {
    const routes = await registeredRoutes(builds.plain, (app) => {
      void app.register(async (r) => {
        r.post("/api/campaigns/:id/pages/:pageId/new-write", async () => ({}));
        r.delete("/api/campaigns/:id/new-thing", async () => ({}));
        r.get("/api/campaigns/:id/new-read", async () => ({}));
      });
    });
    assert.deepEqual(undeclared(routes), ["DELETE /api/campaigns/:id/new-thing", "POST /api/campaigns/:id/pages/:pageId/new-write"]);
  });

  test("a route added anywhere fails until it is placed, a GET with its HEAD", async () => {
    const routes = await registeredRoutes(builds.plain, (app) => {
      void app.register(async (r) => {
        r.get("/api/campaigns/:id/pages/:pageId/new-view", async () => ({}));
        r.post("/api/account/new-thing", async () => ({}));
      });
    });
    assert.deepEqual(unplaced(routes), ["GET /api/campaigns/:id/pages/:pageId/new-view", "HEAD /api/campaigns/:id/pages/:pageId/new-view", "POST /api/account/new-thing"]);
  });

  test("the preview's header reaches only the hook's routes, each in the twin catalog, and every other route, one added anywhere included, answers 400 previewing before it runs, with email or a sign-in provider and without (OPUS-13)", async () => {
    for (const route of PREVIEW_ROUTES) assert.ok((TWIN_ROUTES as readonly string[]).includes(route), `${route} is in the twin catalog, which calls it under a preview`);
    const refused = new Set<string>();
    for (const build of Object.values(builds)) {
      const { app, routes } = await withRoutes(build, (fastify) => {
        void fastify.register(async (r) => {
          r.get("/api/campaigns/:id/pages/:pageId/new-view", async () => ({ leaked: true }));
          r.post("/api/account/new-thing", async () => ({ leaked: true }));
        });
      });
      try {
        await app.ready();
        const keys = keysOf(routes);
        assert.ok(keys.includes("GET /api/campaigns/:id/pages/:pageId/new-view"), "the added route is among them");
        for (const key of keys) {
          const [method, route] = key.split(" ") as [string, string];
          // A list's query is asked for before the session, so it is given, and every other route ignores it.
          const url = `${route.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000000").replace("*", "anything")}?type=person&sort=name`;
          const res = await app.inject({ method: method as "GET", url, headers: { "sec-fetch-site": "same-origin", [PREVIEW_HEADER]: "party", ...(method === "GET" || method === "HEAD" ? {} : { "content-type": "application/json" }) }, ...(method === "GET" || method === "HEAD" ? {} : { payload: key.endsWith("/pages/match") ? '{"q":""}' : "{}" }) });
          if (PREVIEW_ROUTES.has(key)) {
            assert.equal(res.statusCode, 401, `${key} lets the header through to its session check: ${res.body}`);
            continue;
          }
          assert.equal(res.statusCode, 400, `${key}: ${res.body}`);
          if (method !== "HEAD") assert.deepEqual(res.json(), { error: "previewing" }, key);
          refused.add(key);
        }
        const unknown = await app.inject({ method: "GET", url: "/api/no-such-route", headers: { [PREVIEW_HEADER]: "party" } });
        assert.equal(unknown.statusCode, 400, "a path no route has");
      } finally {
        await app.close();
      }
    }
    // The routes that write the tables no policy binds, which a preview's transaction would not stop (server/campaigns/previewWrites.itest.ts).
    for (const key of ["POST /api/sso/start", "GET /api/sso/callback", "POST /api/sso/finish", "POST /api/sso/answer", "DELETE /api/account/sso", "POST /api/password/forgot", "POST /api/sign-in"]) assert.ok(refused.has(key), `${key} is refused`);
  });
});
