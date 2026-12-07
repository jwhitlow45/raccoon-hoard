import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { runSettings } from "#core/testing/property.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { withScope } from "../campaigns/scope.ts";
import {
  buildCase,
  canariesFor,
  closeTwin,
  hiddenTwin,
  openTwin,
  seeded,
  sweep,
  TWIN_ROUTES,
  TwinRun,
  VIEWERS,
  VIEWER_LABELS,
  assertTwins,
  type Twin,
  type TwinCase,
  type TwinRoute,
} from "../fixtures/twins.ts";
import { seedWorld, type SeedWorld } from "../itesting.ts";

/**
 * Every route for every viewer against twin campaigns
 * (docs/design/m4-audiences.md, section 12's Twins and Canaries rows,
 * OPUS-22): for each viewer, each DM, each Player, a Viewer, a member who
 * left and no session, one world of pages of every audience is seeded as
 * the owner into two databases, the second with every row that viewer
 * cannot read changed (server/fixtures/twins.ts). Before any route runs,
 * the viewer's scope must read every content and budget row alike in both,
 * as the policies decide it, so the twins are apart only where the
 * policies say the viewer cannot see. Then every catalog route, called as
 * the viewer from the same devices on an app over each database, must
 * answer alike, spend alike against `rate_events`, `page:writes` and the
 * request limiter, and hold none of the canaries planted in the rows the
 * viewer cannot read, nor may a log line. FC_SEED picks other worlds,
 * twins and orders of the writes, and FC_RUNS runs that many seeds.
 */

const { seed, runs } = runSettings(process.env);
const SEEDS = runs ?? 1;

let a: Twin;
let b: Twin;

before(async () => {
  [a, b] = await Promise.all([openTwin(), openTwin()]);
});

after(async () => {
  await Promise.all([closeTwin(a), closeTwin(b)]);
});

/** Every row the viewer's scope reads in one twin, in each campaign of the case, read as the app's role under the policies. */
async function readAsViewer(t: Twin, c: TwinCase): Promise<unknown> {
  const account = c.viewer.account;
  if (account === null) return null;
  const out: Record<string, unknown> = {};
  for (const campaign of [c.campaign, c.other]) {
    out[campaign] = await withScope(t.pool, { account, campaign }, async (tx) => {
      const rows = async (sql: string) => (await tx.query(sql)).rows;
      return {
        campaigns: await rows("select * from campaigns order by id"),
        members: await rows("select * from campaign_members order by campaign_id, account_id"),
        departures: await rows("select * from page_owner_departures order by campaign_id, account_id"),
        pages: await rows("select * from pages order by id"),
        fields: await rows("select * from page_fields order by page_id, key"),
        links: await rows("select * from page_links order by source_page_id, id"),
        reveals: await rows("select * from reveals order by id"),
        bytes: await rows("select * from page_bytes order by campaign_id, owner_id nulls first"),
      };
    });
  }
  return out;
}

/** Statuses by route across every viewer and seed, for the check that the runs reached what they test. */
const outcomes = new Map<string, Map<TwinRoute, number[]>>();
const timings: Array<{ viewer: string; ms: number; steps: number }> = [];

describe("every catalog route answers alike in twins apart only in rows the viewer cannot read", () => {
  for (let run = 0; run < SEEDS; run++) {
    for (const [i, name] of VIEWERS.entries()) {
      test(`${VIEWER_LABELS[name]}${SEEDS > 1 ? `, seed ${seed + run}` : ""}`, async () => {
        const started = performance.now();
        const rand = seeded(seed + run * VIEWERS.length + i);
        const c = buildCase(name, rand);
        const twin = hiddenTwin(c, rand);
        const kept = new Map(c.world.pages.map((p) => [p.id, p.title]));
        assert.ok(twin.pages.filter((p) => kept.get(p.id) !== p.title).length >= 8, "the twins are apart in many pages");
        await Promise.all([seedWorld(a.owner, c.world), seedWorld(b.owner, twin)]);
        assert.deepStrictEqual(await readAsViewer(b, c), await readAsViewer(a, c), "the viewer's scope reads every row alike in both twins");
        const canaries = canariesFor([c.world, twin], c.viewer.account);
        const planted = new Set([...canaries.text.values(), ...canaries.ids.values()].map((what) => what.split(" of ")[0]));
        for (const what of ["the title", "body text", "a other_names value", "the sentence", "the ID", "a history row's ID", "a history row's time"]) assert.ok(planted.has(what), `${what} is planted`);
        if (name !== "ash") assert.ok(planted.has("a reader's account ID"), "reader IDs are planted");
        if (name !== "ash" && name !== "bree") assert.ok(planted.has("the name"), "the other campaign's name is planted");
        const r = new TwinRun(a, b, VIEWER_LABELS[name], [c.world, twin], canaries);
        await sweep(r, c, twin, rand);
        outcomes.set(`${name} ${run}`, r.outcomes);
        timings.push({ viewer: name, ms: performance.now() - started, steps: [...r.outcomes.values()].reduce((n, s) => n + s.length, 0) });
      });
    }
  }

  test("the runs reached what they test: each write succeeded for some writer and was refused for each reader", (ctx) => {
    const of = (viewer: string, route: TwinRoute) => [...outcomes.entries()].filter(([k]) => k.startsWith(`${viewer} `)).flatMap(([, m]) => m.get(route) ?? []);
    const ok = (s: number) => s >= 200 && s < 300;
    for (const route of TWIN_ROUTES) {
      if (route.startsWith("HEAD")) continue;
      assert.ok(of("ash", route).some(ok), `a DM's ${route} succeeded`);
    }
    for (const route of ["POST /api/campaigns/:id/pages/:pageId/body", "POST /api/campaigns/:id/pages/:pageId/properties", "DELETE /api/campaigns/:id/pages/:pageId"] as const) {
      assert.ok(of("bree", route).some(ok), `a Player's ${route} on their own page succeeded`);
      assert.ok(of("vale", route).every((s) => !ok(s)), `a Viewer's ${route} never succeeded`);
      assert.ok(of("lee", route).every((s) => !ok(s)), `the leaver's ${route} never succeeded`);
    }
    assert.ok(of("bree", "GET /api/campaigns/:id/pages/:pageId").filter(ok).length >= 6, "a Player read the party's pages, those shared with her and her own");
    assert.ok(of("vale", "GET /api/campaigns/:id/pages/:pageId").some(ok), "a Viewer read the party's pages");
    assert.ok(of("bree", "POST /api/campaigns/:id/pages").includes(409), "a Player met their cap while the DMs' was passed in her twin");
    assert.ok(of("none", "GET /api/campaigns/:id/pages/:pageId").every((s) => s === 401), "no session reads nothing");
    for (const t of timings) ctx.diagnostic(`${t.viewer}: ${t.steps} steps in ${Math.round(t.ms)} ms`);
  });
});

describe("the harness fails twins that differ where the viewer can see", () => {
  /** A fresh case for Bree and its twin, seeded, with a run ready. */
  async function ready(change?: (twin: SeedWorld, c: TwinCase) => void): Promise<{ c: TwinCase; twin: SeedWorld; run: TwinRun }> {
    const rand = seeded(seed);
    const c = buildCase("bree", rand);
    const twin = hiddenTwin(c, rand);
    change?.(twin, c);
    await Promise.all([seedWorld(a.owner, c.world), seedWorld(b.owner, twin)]);
    return { c, twin, run: new TwinRun(a, b, "Bree", [c.world, twin], canariesFor([c.world, twin], c.viewer.account)) };
  }
  const page = (c: TwinCase, name: string) => `/api/campaigns/${c.campaign}/pages/${c.pages[name]}`;

  test("a twin built with a change to a row the viewer reads is refused by the model", () => {
    const rand = seeded(seed);
    const c = buildCase("bree", rand);
    const twin = hiddenTwin(c, rand);
    twin.pages.find((p) => p.id === c.pages.party1)!.title = "Changed where Bree reads it";
    assert.throws(() => assertTwins(c.world, twin, c.viewer.account), /differ only in rows the viewer cannot read/);
  });

  test("a title the viewer reads, changed in one twin, fails the same body", async () => {
    const { c, run } = await ready((twin, c) => void (twin.pages.find((p) => p.id === c.pages.party1)!.title = "Changed where Bree reads it"));
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "party1"), c.viewer.reads), /the same headers but Date/);
    const { c: d, run: same } = await ready((twin, d) => void (twin.pages.find((p) => p.id === d.pages.party1)!.title = twin.pages.find((p) => p.id === d.pages.party1)!.title.replace(/.$/, "z")));
    await assert.rejects(same.call("GET /api/campaigns/:id/pages/:pageId", page(d, "party1"), d.viewer.reads), /the same body/);
  });

  test("a time a step writes in one twin alone fails, as does a time moved to a later step", async () => {
    const { c, run } = await ready();
    await b.owner.query("update pages set updated_at = now() where id = $1", [c.pages.party1]);
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "party1"), c.viewer.reads), /the same body/);
    const second = await ready();
    const read = () => second.run.call("GET /api/campaigns/:id/pages/:pageId", page(second.c, "bree1"), second.c.viewer.writes[0]!);
    await second.run.call("POST /api/campaigns/:id/pages/:pageId/type", `${page(second.c, "bree1")}/type`, second.c.viewer.writes[0]!, { type: "person" });
    await read();
    await b.owner.query("update pages set updated_at = now() where id = $1", [second.c.pages.bree1]);
    await assert.rejects(read(), /the same body/);
  });

  test("a page the viewer cannot read, named in an answer, is a canary", async () => {
    const { c, twin } = await ready();
    const canaries = canariesFor([c.world, twin], c.viewer.account);
    const title = c.world.pages.find((p) => p.id === c.pages.party1)!.title;
    canaries.text.set(title, "a planted title");
    const run = new TwinRun(a, b, "Bree", [c.world, twin], canaries);
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "party1"), c.viewer.reads), /holds a planted title/);
  });

  test("a write spent in one twin alone, or a request, fails the drain", async () => {
    const { c, run } = await ready();
    const device = c.viewer.writes[0]!;
    const extra = { method: "POST" as const, url: `/api/campaigns/${c.campaign}/pages/${randomUUID()}/type`, payload: JSON.stringify({ type: "person" }), remoteAddress: device.ip, headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${device.session!.token}`, [PAGE_SESSION_HEADER]: device.session!.id } };
    await a.app.inject(extra);
    await assert.rejects(run.drain(device, "writes", c.campaign), /the same status/);
    await a.app.inject({ method: "GET", url: "/api/config", remoteAddress: c.viewer.reads.ip, headers: { cookie: `hoard=${c.viewer.reads.session!.token}` } });
    await assert.rejects(run.drain(c.viewer.reads, "requests", c.campaign), /the same status/);
  });

  test("a slow limit spent in one twin alone fails the next step", async () => {
    const { c, run } = await ready();
    await a.owner.query("insert into rate_events (key, at) values ($1, now())", [`pages:new:only-me:${c.accounts.bree}`]);
    await assert.rejects(run.call("GET /api/campaigns/:id", `/api/campaigns/${c.campaign}`, c.viewer.reads), /slow limits spent alike/);
  });
});
