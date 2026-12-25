import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { runSettings } from "#core/testing/property.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { PREVIEW_HEADER, PREVIEW_PARTY } from "#shared/preview.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { storedImagePaths } from "../images/paths.ts";
import {
  buildCase,
  canariesFor,
  closeTwin,
  hiddenChange,
  hiddenTwin,
  openTwin,
  plant,
  seeded,
  sweep,
  TWIN_ROUTES,
  twinClock,
  TwinRun,
  VIEWERS,
  VIEWER_LABELS,
  assertTwins,
  visibleTo,
  writeImageFiles,
  pointText,
  readsPage,
  type Answer,
  type Twin,
  type TwinCase,
  type TwinRoute,
} from "../fixtures/twins.ts";
import { startEgressStub, type EgressStub } from "../fixtures/egressStub.ts";
import { freshIp, seedWorld, type SeedWorld } from "../itesting.ts";
import { PREVIEW_ROUTES, QUERY_PREVIEW_ROUTES } from "./preview.ts";
import { PIPELINE } from "../images/budget.ts";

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
/** A stand-in for squid and the internet, which both twins fetch from by address (docs/design/m4b-images.md, section 12, Twins). */
let stub: EgressStub;

let opened: Twin[] = [];

/** The address the stand-in serves `bytes` at, named by their digest, so the same bytes have the same address in every step. */
function address(bytes: Buffer): string {
  const name = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return stub.picture("pictures.example.com", `/${name}.png`, bytes);
}

// Each twin that opened is closed, and its database dropped, even when the other failed to open.
before(async () => {
  stub = await startEgressStub();
  stub.dns.set("pictures.example.com", ["93.184.215.14"]);
  const egress = { strictProxy: stub.strictProxy, publicProxy: stub.publicProxy, ca: stub.ca };
  const settled = await Promise.allSettled([openTwin({ egress }), openTwin({ egress })]);
  opened = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  [a, b] = opened as [Twin, Twin];
});

after(async () => {
  await Promise.all(opened.map(closeTwin));
  await stub?.close();
});

/**
 * Every row the viewer's scope reads in one twin, in each campaign of the
 * case, read as the app's role under the policies, a preview's in its
 * read-only transaction with the preview set, as `withViewer()` sets it.
 */
async function readAsViewer(t: Twin, c: TwinCase): Promise<unknown> {
  const account = c.viewer.account;
  if (account === null) return null;
  const preview = c.viewer.reads.preview;
  const out: Record<string, unknown> = {};
  for (const campaign of [c.campaign, c.other]) {
    const read = preview === undefined ? withScope : withReadOnlyScope;
    out[campaign] = await read(t.pool, { account, campaign }, async (tx) => {
      if (preview !== undefined) await setPreview(tx, preview);
      const rows = async (sql: string) => (await tx.query(sql)).rows;
      return {
        campaigns: await rows("select * from campaigns order by id"),
        members: await rows("select * from campaign_members order by campaign_id, account_id"),
        departures: await rows("select * from page_owner_departures order by campaign_id, account_id"),
        pages: await rows("select * from pages order by id"),
        fields: await rows("select * from page_fields order by page_id, key"),
        links: await rows("select * from page_links order by source_page_id, id"),
        reveals: await rows("select * from reveals order by id"),
        // A preview's routes read no budget, as visibleTo() says.
        bytes: preview === undefined ? await rows("select * from page_bytes order by campaign_id, owner_id nulls first") : [],
        images: await rows("select * from assets order by id"),
        uses: await rows("select * from asset_uses order by page_id, part, asset_id, source_secret nulls first"),
        imageBytes: preview === undefined ? await rows("select * from image_bytes order by campaign_id, owner_id nulls first") : [],
        secrets: await rows("select * from page_secrets order by page_id, id"),
        orders: await rows("select * from secret_order_changes order by page_id, first_id, second_id"),
        trueValues: await rows("select * from page_true_values order by page_id, part"),
        stamps: await rows("select * from secret_stamps order by page_id, reader nulls first"),
      };
    });
  }
  return out;
}

/**
 * That a twin's scoped reads name exactly the pages, fields and links the
 * model gives the viewer in each campaign, none where it gives none, so
 * the check of the two twins against each other cannot pass on two empty
 * reads, and a policy stricter than section 2 fails too.
 */
function asModelSays(read: unknown, world: SeedWorld, c: TwinCase, which: string): void {
  if (c.viewer.account === null) return;
  const model = visibleTo(world, c.viewer.reader);
  for (const campaign of [c.campaign, c.other]) {
    type Use = { page_id: string; part: string; asset_id: string; source_secret: string | null; focus_x: number | null; focus_y: number | null; description: string | null };
    const rows = (
      read as Record<
        string,
        {
          pages: Array<{ id: string }>;
          fields: Array<{ page_id: string; key: string }>;
          links: Array<{ source_page_id: string; id: string }>;
          images: Array<{ id: string }>;
          uses: Use[];
          secrets: Array<{ page_id: string; id: string }>;
          orders: Array<{ first_id: string; second_id: string }>;
          trueValues: Array<{ page_id: string; part: string }>;
          stamps: Array<{ page_id: string; reader: string | null; stamped_at: Date }>;
        }
      >
    )[campaign]!;
    const pagesOf = new Set(world.pages.filter((p) => p.campaign === campaign).map((p) => p.id));
    const sorted = (xs: string[]) => [...xs].sort();
    assert.deepStrictEqual(
      {
        pages: sorted(rows.pages.map((p) => p.id)),
        fields: sorted(rows.fields.map((f) => `${f.page_id} ${f.key}`)),
        links: sorted(rows.links.map((l) => `${l.source_page_id} ${l.id}`)),
        images: sorted(rows.images.map((i) => i.id)),
        uses: sorted(rows.uses.filter((u) => u.part === "body").map((u) => `${u.page_id} ${u.asset_id} ${u.source_secret ?? ""}`)),
        // A cover is a use of part `cover`, read under its page's R with its point and words (docs/design/m4b-covers.md, section 2),
        // and a true cover one of part `true_cover`, read under its real name's audience too (M4C3-OPUS-5).
        covers: sorted(rows.uses.filter((u) => u.part === "cover" || u.part === "true_cover").map((u) => `${u.page_id} ${u.asset_id} ${u.focus_x} ${u.focus_y} ${u.description}${u.part === "true_cover" ? " true" : ""}`)),
        // Secrets and the order changes between two a viewer reads (docs/design/m4-audiences.md, section 2).
        secrets: sorted(rows.secrets.map((sc) => `${sc.page_id} ${sc.id}`)),
        orders: sorted(rows.orders.map((o) => `${o.first_id} ${o.second_id}`)),
        // Real names and values only some of a page's readers read (docs/design/m4-audiences.md, section 5.10).
        trueValues: sorted(rows.trueValues.map((tv) => `${tv.page_id} ${tv.part}`)),
        // Deleted secrets' stamps, the DMs' and a Player's own (M4C2-SEC-05).
        stamps: sorted(rows.stamps.map((t) => `${t.page_id} ${t.reader ?? "dms"} ${t.stamped_at.toISOString()}`)),
      },
      {
        pages: sorted(model.pages.filter((p) => p.campaign === campaign).map((p) => p.id)),
        fields: sorted(model.fields.filter((f) => pagesOf.has(f.page)).map((f) => `${f.page} ${f.key}`)),
        links: sorted(model.links.filter((l) => l.campaign === campaign).map((l) => `${l.source} ${l.id}`)),
        images: sorted(model.images.filter((i) => i.campaign === campaign).map((i) => i.id)),
        uses: sorted(model.uses.filter((u) => u.campaign === campaign).map((u) => `${u.page} ${u.image} ${u.secret ?? ""}`)),
        covers: sorted(model.covers.filter((cv) => cv.campaign === campaign).map((cv) => `${cv.page} ${cv.image} ${cv.x} ${cv.y} ${cv.description}${cv.part === "true_cover" ? " true" : ""}`)),
        secrets: sorted(model.secrets.filter((sc) => sc.campaign === campaign).map((sc) => `${sc.page} ${sc.id}`)),
        orders: sorted(model.orders.filter((o) => o.campaign === campaign).map((o) => `${o.first} ${o.second}`)),
        trueValues: sorted(model.trueValues.filter((tv) => tv.campaign === campaign).map((tv) => `${tv.page} ${tv.part}`)),
        stamps: sorted(model.stamps.filter((t) => t.campaign === campaign).map((t) => `${t.page} ${t.reader ?? "dms"} ${t.at.toISOString()}`)),
      },
      `${which}: the viewer's scope reads what the model gives it`,
    );
  }
}

/** Every row a route could change in the case's campaigns, as the owner reads it, apart from the limits' and the sessions'. */
async function rowsOf(t: Twin, c: TwinCase): Promise<unknown> {
  const rows = async (sql: string) => (await t.owner.query(sql, [[c.campaign, c.other]])).rows;
  return {
    campaigns: await rows("select * from campaigns where id = any($1) order by id"),
    members: await rows("select * from campaign_members where campaign_id = any($1) order by campaign_id, account_id"),
    pages: await rows("select * from pages where campaign_id = any($1) order by id"),
    fields: await rows("select * from page_fields where campaign_id = any($1) order by page_id, key"),
    links: await rows("select * from page_links where campaign_id = any($1) order by source_page_id, id"),
    reveals: await rows("select * from reveals where campaign_id = any($1) order by id"),
    bytes: await rows("select * from page_bytes where campaign_id = any($1) order by campaign_id, owner_id nulls first"),
    history: await rows("select * from history_bytes where campaign_id = any($1) order by campaign_id"),
    invites: await rows("select * from campaign_invites where campaign_id = any($1) order by id"),
    images: await rows("select * from assets where campaign_id = any($1) order by id"),
    uses: await rows("select * from asset_uses where campaign_id = any($1) order by page_id, part, asset_id"),
    imageBytes: await rows("select * from image_bytes where campaign_id = any($1) order by campaign_id, owner_id nulls first"),
    secrets: await rows("select * from page_secrets where campaign_id = any($1) order by page_id, id"),
    trueValues: await rows("select * from page_true_values where campaign_id = any($1) order by page_id, part"),
    stamps: await rows("select * from secret_stamps where campaign_id = any($1) order by page_id, reader nulls first"),
  };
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
        const previewing = c.viewer.reads.preview !== undefined;
        const twin = hiddenTwin(c, rand);
        const kept = new Map(c.world.pages.map((p) => [p.id, p.title]));
        assert.ok(twin.pages.filter((p) => kept.get(p.id) !== p.title).length >= 8, "the twins are apart in many pages");
        await Promise.all([seedWorld(a.owner, c.world), seedWorld(b.owner, twin)]);
        writeImageFiles(a, c.world);
        writeImageFiles(b, twin);
        const [readA, readB] = [await readAsViewer(a, c), await readAsViewer(b, c)];
        assert.deepStrictEqual(readB, readA, "the viewer's scope reads every row alike in both twins");
        asModelSays(readA, c.world, c, "twin A");
        asModelSays(readB, twin, c, "twin B");
        const canaries = canariesFor([c.world, twin], c.viewer.reader);
        const planted = new Set([...canaries.text.values(), ...canaries.ids.values(), ...[...canaries.readers.values()].flatMap((m) => [...m.values()])].map((what) => what.split(" of ")[0]));
        for (const what of ["the title", "body text", "a other_names value", "the sentence", "the ID", "a history row's ID", "a history row's time", "the counted bytes"]) assert.ok(planted.has(what), `${what} is planted`);
        assert.ok([...canaries.ids.values()].includes("the ID of an image it cannot read"), "image IDs are planted");
        // Every viewer but no session reads some covers and not others, so both kinds of cover are in every run.
        if (name !== "none" && name !== "lee") {
          for (const what of ["the description of a cover it cannot read", "the point of a cover it cannot read"]) assert.ok([...canaries.text.values()].includes(what), `${what} is planted`);
          assert.ok(visibleTo(c.world, c.viewer.reader).covers.length > 0, "the viewer reads some covers");
        }
        if (name !== "ash") assert.ok(planted.has("a reader's account ID"), "reader IDs are planted");
        // Every viewer but the DMs meets a deleted secret's stamp it cannot read (M4C2-SEC-05).
        if (name !== "ash" && name !== "wren") assert.ok(planted.has("a deleted secret's stamp time"), "stamp times are planted");
        if (name === "bree" || name === "corin" || name === "ashAsBree") assert.ok(visibleTo(c.world, c.viewer.reader).stamps.length > 0, "the viewer reads a stamp of their own");
        // Every viewer but the DMs reads some secrets of a page and not others (docs/design/m4-audiences.md, section 5.9).
        if (name !== "ash" && name !== "wren") assert.ok(planted.has("text"), "a secret's text is planted");
        if (name !== "none" && name !== "lee") assert.ok(visibleTo(c.world, c.viewer.reader).secrets.length > 0, "the viewer reads some secrets");
        if (name !== "ash" && name !== "bree" && !previewing) assert.ok(planted.has("the name"), "the other campaign's name is planted");
        // Every viewer but the DMs meets a real name, a true Other name and a field's value it cannot read, and every viewer the
        // label of a mention in a page it cannot read (docs/design/m4-audiences.md, sections 5.10 and 5.11).
        if (name !== "ash" && name !== "wren") {
          for (const what of ["a real name it cannot read", "a true other_names value it cannot read", "a true class value it cannot read"]) assert.ok(planted.has(what), `${what} is planted`);
          assert.ok([...canaries.ids.values()].includes("the ID of a true value it cannot read"), "the IDs of true values are planted");
        }
        assert.ok(planted.has("the label"), "a hidden mention's label is planted");
        if (name !== "none" && name !== "lee") assert.ok(visibleTo(c.world, c.viewer.reader).trueValues.length > 0, "the viewer reads some true values");
        // A real name or a value only the DMs or another Player read stands in twin B alone on a page the viewer reads.
        if (!["ash", "wren", "none", "lee"].includes(name)) {
          const onlyB = twin.trueValues!.filter((tv) => !c.world.trueValues!.some((x) => x.id === tv.id));
          assert.ok(onlyB.some((tv) => readsPage(twin, c.viewer.reader, twin.pages.find((p) => p.id === tv.page)!)), "twin B alone holds a value the viewer cannot read on a page they read");
        }
        const r = new TwinRun(a, b, VIEWER_LABELS[name], [c.world, twin], canaries);
        // A preview writes nothing: every row the routes could change stands as it was in twin A, whose rows no change between steps touches.
        const before = previewing ? await rowsOf(a, c) : null;
        let changes = 0;
        await sweep(r, c, twin, rand, {
          address,
          // A change to a row the viewer cannot read lands in twin B alone between steps, and every later answer must still match. Before
          // any route has written, the twins' scoped reads must still match each other and the model (commit 2's As built, OPUS-5).
          between: async (phase) => {
            const change = await hiddenChange(c, twin, b.owner, rand);
            if (change === null) return;
            changes++;
            plant(canaries, change);
            if (phase !== "reads") return;
            const [againA, againB] = [await readAsViewer(a, c), await readAsViewer(b, c)];
            assert.deepStrictEqual(againB, againA, "after a change between steps, the viewer's scope still reads every row alike in both twins");
            asModelSays(againB, twin, c, "twin B after a change between steps");
          },
        });
        if (before !== null) assert.deepStrictEqual(await rowsOf(a, c), before, "a preview changed nothing");
        // A writer's screen drops a pages field's entry whose handle a body save's labels and link map both lack, as one
        // another writer took away, so every route, a field's write, an alias's rewrite, Change type and Duplicate among
        // them, leaves each attached row of a field holding a label, and an entry whose page is in the trash stays
        // (M4C3-ASTRA-15).
        for (const [which, t] of [["twin A", a], ["twin B", b]] as const) {
          const { rows } = await t.owner.query("select source_page_id, id, source_part from page_links where campaign_id = any($1) and source_part <> 'body' and detached_at is null and label is null", [[c.campaign, c.other]]);
          assert.deepStrictEqual(rows, [], `${which}: every attached row of a pages field holds a label`);
        }
        // With no session the run calls each route over a few pages, so fewer steps take a change between them.
        assert.ok(changes >= (name === "none" ? 4 : 30), `rows the viewer cannot read changed between steps (${changes})`);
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
    for (const route of ["POST /api/campaigns/:id/pages/:pageId/body", "POST /api/campaigns/:id/pages/:pageId/properties", "DELETE /api/campaigns/:id/pages/:pageId", "POST /api/campaigns/:id/pages/:pageId/duplicate"] as const) {
      assert.ok(of("bree", route).some(ok), `a Player's ${route} on their own page succeeded`);
      assert.ok(of("vale", route).every((s) => !ok(s)), `a Viewer's ${route} never succeeded`);
      assert.ok(of("lee", route).every((s) => !ok(s)), `the leaver's ${route} never succeeded`);
    }
    assert.ok(of("bree", "GET /api/campaigns/:id/pages/:pageId").filter(ok).length >= 6, "a Player read the party's pages, those shared with her and her own");
    assert.ok(of("vale", "GET /api/campaigns/:id/pages/:pageId").some(ok), "a Viewer read the party's pages");
    assert.ok(of("bree", "POST /api/campaigns/:id/pages").includes(409), "a Player met their cap while the DMs' was passed in her twin");
    // **Duplicate** past a Player's own cap, which the DMs' pages in her twin never reach.
    assert.ok(of("bree", "POST /api/campaigns/:id/pages/:pageId/duplicate").includes(409), "a Player's copy met her cap while the DMs' was passed in her twin");
    // A reader's write on a page shared with them answers 403 read_only, where milestone 3's code answered 500 for a body save at its
    // revision and 404 for the rest (commit 2's report, "Leaks found", docs/design/m4-audiences.md, section 2, OPUS-26).
    for (const route of ["POST /api/campaigns/:id/pages/:pageId/body", "POST /api/campaigns/:id/pages/:pageId/properties", "POST /api/campaigns/:id/pages/:pageId/type", "DELETE /api/campaigns/:id/pages/:pageId", "POST /api/campaigns/:id/pages/:pageId/restore", "POST /api/campaigns/:id/pages/:pageId/audience", "POST /api/campaigns/:id/pages/:pageId/duplicate"] as const) {
      assert.ok(of("bree", route).includes(403) && of("corin", route).includes(403), `a Player's ${route} on a page shared with them answered 403`);
      assert.ok(of("vale", route).every((s) => s === 403 || s === 404) && of("vale", route).includes(403), `a Viewer's ${route} answered 403, or 404 for a path that names no page`);
    }
    for (const viewer of ["bree", "corin", "vale", "lee", "none"]) assert.ok(of(viewer, "POST /api/campaigns/:id/pages/:pageId/audience").every((s) => !ok(s)), `${viewer} changed no audience`);
    // Images (docs/design/m4b-images.md, section 12, Twins and Every route, every role).
    const upload = "POST /api/campaigns/:id/pages/:pageId/images" as const;
    const image = "GET /api/campaigns/:id/images/:imageId/:size" as const;
    assert.ok(of("bree", upload).some(ok) && of("bree", upload).includes(403) && of("bree", upload).includes(404), "a Player added images to her own pages alone, refused 403 on pages she reads and 404 on the rest");
    for (const viewer of ["vale", "lee", "none"]) assert.ok(of(viewer, upload).every((s) => !ok(s)), `${viewer} added no image`);
    assert.ok(of("ash", upload).includes(404), "a DM's upload to a Player's own page answered 404");
    // Fetches by address answer as uploads do, from the same stand-in host for both twins (section 5.5).
    const fetch = "POST /api/campaigns/:id/pages/:pageId/images/fetch" as const;
    assert.ok(of("ash", fetch).some(ok), "a DM fetched images by address");
    assert.ok(of("bree", fetch).length > 0, "a Player's fetches were answered alike");
    for (const viewer of ["vale", "lee", "none"]) assert.ok(of(viewer, fetch).length > 0 && of(viewer, fetch).every((s) => !ok(s)), `${viewer} fetched no image`);
    for (const viewer of ["ash", "bree", "vale", "ashAsBree", "ashAsParty"]) assert.ok(of(viewer, image).some(ok) && of(viewer, image).includes(404), `${viewer} read some images and met 404 for others`);
    for (const viewer of ["lee"]) assert.ok(of(viewer, image).every((s) => s === 404), `${viewer} read no image`);
    assert.ok(of("none", image).every((s) => s === 401), "no session reads no image");
    assert.ok(of("bree", "POST /api/campaigns/:id/pages/:pageId/audience").includes(400), "a Player's own only-me page keeps its audience (400)");
    // Covers (docs/design/m4b-covers.md, section 12, Twins): a writer sets one on their own pages, a reader of a page meets
    // 403, an image of another budget or none 400 image_refused, and no one who writes nothing ever sets one.
    const cover = "POST /api/campaigns/:id/pages/:pageId/cover" as const;
    for (const viewer of ["ash", "bree", "corin"]) assert.ok(of(viewer, cover).some(ok) && of(viewer, cover).includes(400) && of(viewer, cover).includes(404), `${viewer} set covers, met image_refused and a page they cannot read`);
    assert.ok(of("bree", cover).includes(403), "a Player's cover on a page shared with her answered 403");
    assert.ok(of("ash", cover).includes(409), "a DM's cover on a page in the trash answered 409");
    for (const viewer of ["vale", "lee", "none"]) assert.ok(of(viewer, cover).length > 0 && of(viewer, cover).every((s) => !ok(s)), `${viewer} set no cover`);
    assert.ok(of("ash", image).length > of("lee", image).length, "the small file was read beside the others");
    assert.ok(of("ash", "POST /api/campaigns/:id/pages/:pageId/audience").includes(409), "a DM's list naming a Viewer met readers_changed");
    assert.ok(of("bree", "GET /api/campaigns/:id/pages/:pageId/history").every((s) => s === 403 || s === 404), "a Player reads no history");
    assert.ok(of("none", "GET /api/campaigns/:id/pages/:pageId").every((s) => s === 401), "no session reads nothing");
    // Under a preview, every route the hook lets the header through reads as the Player or the party, and every other answers 400 previewing
    // (docs/design/m4-audiences.md, sections 4 and 5.4, OPUS-13). So a route added to the catalog and missed by the hook fails here, or in the
    // twins' answers when it reads as the DM.
    for (const viewer of ["ashAsBree", "ashAsParty"]) {
      for (const route of TWIN_ROUTES) {
        const seen = of(viewer, route);
        // The image route takes the preview by its query and answers its header with 400 previewing (docs/design/m4b-images.md, section 5.3).
        if (QUERY_PREVIEW_ROUTES.has(route)) assert.ok(seen.some(ok) && (route.startsWith("HEAD") || seen.includes(400)), `${viewer}'s ${route} read by the query and refused the header (${seen.join(", ")})`);
        else if (!PREVIEW_ROUTES.has(route)) assert.ok(seen.length > 0 && seen.every((s) => s === 400), `${viewer}'s ${route} answered 400 previewing (${seen.join(", ")})`);
        else if (!route.startsWith("HEAD")) assert.ok(seen.some(ok), `${viewer}'s ${route} succeeded`);
      }
      assert.ok(of(viewer, "GET /api/campaigns/:id").includes(403), `${viewer} met dm_only in a campaign where Ash is a Player`);
    }
    assert.ok(of("ashAsBree", "GET /api/campaigns/:id/pages/:pageId").filter(ok).length < of("ash", "GET /api/campaigns/:id/pages/:pageId").filter(ok).length, "a preview reads fewer pages than its DM");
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
    writeImageFiles(a, c.world);
    writeImageFiles(b, twin);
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

  // Bree reads the party page's real name, so its page row title, the alias, shows in its menu's rows alone, and these
  // tests change the title of a page shared with her that has no alias.
  test("a title the viewer reads, changed in one twin, fails the same body", async () => {
    const { c, run } = await ready((twin, c) => void (twin.pages.find((p) => p.id === c.pages.chosenB)!.title = "Changed where Bree reads it"));
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "chosenB"), c.viewer.reads), /the same headers but Date/);
    const { c: d, run: same } = await ready((twin, d) => void (twin.pages.find((p) => p.id === d.pages.chosenB)!.title = twin.pages.find((p) => p.id === d.pages.chosenB)!.title.replace(/.$/, "z")));
    await assert.rejects(same.call("GET /api/campaigns/:id/pages/:pageId", page(d, "chosenB"), d.viewer.reads), /the same body/);
  });

  test("a real name or a Status the viewer reads, changed in one twin, fails, and a real name it cannot read is a canary (docs/design/m4-audiences.md, section 5.10)", async () => {
    const truth = (w: SeedWorld, id: string, part: string) => w.trueValues!.find((tv) => tv.page === id && tv.part === part)!;
    const { c, run } = await ready((twin, c) => void (truth(twin, c.pages.party1!, "title").value = "Changed where Bree reads it"));
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "party1"), c.viewer.reads), /the same headers but Date|the same body/, "a real name revealed to the party");
    const { c: d, run: status } = await ready((twin, d) => {
      const tv = truth(twin, d.pages.chosenB!, "status");
      tv.value = tv.value === "dead" ? "alive" : "dead";
    });
    await assert.rejects(status.call("GET /api/campaigns/:id/pages/:pageId", page(d, "chosenB"), d.viewer.reads), /the same headers but Date|the same body/, "a Status only Bree and the DMs read");
    const { c: e, twin } = await ready();
    const canaries = canariesFor([e.world, twin], e.viewer.account);
    assert.equal(canaries.text.get(truth(e.world, e.pages.partyPlace!, "title").value as string), "a real name it cannot read", "the real name behind the alias Bree reads");
    canaries.text.set(truth(e.world, e.pages.party1!, "title").value as string, "a planted real name");
    await assert.rejects(new TwinRun(a, b, "Bree", [e.world, twin], canaries).call("GET /api/campaigns/:id/pages/:pageId", page(e, "party1"), e.viewer.reads), /holds a planted real name/);
  });

  test("a time written in one twin alone, before the first step or between two steps, fails", async () => {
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
    const title = c.world.pages.find((p) => p.id === c.pages.chosenB)!.title;
    canaries.text.set(title, "a planted title");
    const run = new TwinRun(a, b, "Bree", [c.world, twin], canaries);
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "chosenB"), c.viewer.reads), /holds a planted title/);
  });

  test("an image the viewer reads, its file changed in one twin, fails, and one it cannot read is a canary", async () => {
    const { c, twin, run } = await ready();
    const image = twin.images!.find((i) => i.id === c.images.dmParty)!;
    writeFileSync(storedImagePaths(b.imageDir, { campaignId: image.campaign, id: image.id, pipeline: PIPELINE, phone: image.phone }).full, Buffer.from("Changed where Bree reads it"));
    await assert.rejects(run.call("GET /api/campaigns/:id/images/:imageId/:size", `/api/campaigns/${c.campaign}/images/${image.id}/full`, c.viewer.reads), /the same headers but Date/);
    const canaries = canariesFor([c.world, twin], c.viewer.account);
    assert.equal(canaries.ids.get(c.images.dmHidden!), "the ID of an image it cannot read");
    canaries.ids.set(c.images.dmParty!, "a planted image ID");
    const page = await new TwinRun(a, b, "Bree", [c.world, twin], canaries).call("GET /api/campaigns/:id/pages/:pageId", `/api/campaigns/${c.campaign}/pages/${c.pages.party1}`, c.viewer.reads).catch((err: Error) => err);
    assert.match(String(page), /holds a planted image ID/);
  });

  test("a cover the viewer reads, its point or words changed in one twin, fails, and a hidden cover's words and point are canaries", async () => {
    const { c, run } = await ready((twin, c) => {
      const cv = twin.covers!.find((x) => x.page === c.pages.party1)!;
      cv.x = cv.x === 1 ? 2 : cv.x - 1;
    });
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "chosenB"), c.viewer.reads), /the same headers but Date|the same body/, "a link map's cover");
    const { c: d, run: words } = await ready((twin, d) => void (twin.covers!.find((x) => x.page === d.pages.party1)!.description = "Changed where Bree reads it"));
    await assert.rejects(words.call("GET /api/campaigns/:id/pages/:pageId", page(d, "party1"), d.viewer.reads), /the same headers but Date|the same body/, "the page answer's cover");
    const { c: e, twin } = await ready();
    const canaries = canariesFor([e.world, twin], e.viewer.account);
    const hidden = e.world.covers!.find((x) => x.page === e.pages.dms1)!;
    assert.equal(canaries.text.get(hidden.description), "the description of a cover it cannot read");
    assert.equal(canaries.text.get(pointText(hidden)), "the point of a cover it cannot read");
    assert.equal(canaries.ids.get(e.images.dmHiddenCover!), "the ID of an image it cannot read", "an image only a hidden page's cover uses");
    // The party page's own cover, which Bree reads, planted as if hidden, is found in its page answer.
    const seen = e.world.covers!.find((x) => x.page === e.pages.party1)!;
    for (const [canary, what] of [[seen.description, "a planted description"], [pointText(seen), "a planted point"]] as const) {
      const planted = canariesFor([e.world, twin], e.viewer.account);
      planted.text.set(canary, what);
      const found = await new TwinRun(a, b, "Bree", [e.world, twin], planted).call("GET /api/campaigns/:id/pages/:pageId", page(e, "party1"), e.viewer.reads).catch((err: Error) => err);
      assert.match(String(found), new RegExp(`holds ${what}`));
    }
  });

  test("a refused cover may name the image it sent and nothing else", async () => {
    const { c, run } = await ready();
    // Bree's own page, with the DMs' image only a hidden page's cover uses: refused, naming only what she sent.
    const { a: res } = await run.call("POST /api/campaigns/:id/pages/:pageId/cover", `${page(c, "bree1")}/cover`, c.viewer.writes[0]!, { cover: { image: c.images.dmHiddenCover, x: 0.5, y: 0.5, description: "" } });
    assert.deepEqual([res.statusCode, res.json()], [400, { error: "image_refused", ids: [c.images.dmHiddenCover] }]);
  });

  test("a page ID the viewer cannot read, named in an answer, is a canary", async () => {
    const { c, twin } = await ready();
    const canaries = canariesFor([c.world, twin], c.viewer.account);
    canaries.ids.set(c.pages.party1!, "a planted page ID");
    const run = new TwinRun(a, b, "Bree", [c.world, twin], canaries);
    await assert.rejects(run.call("GET /api/campaigns/:id/pages/:pageId", page(c, "party1"), c.viewer.reads), /holds a planted page ID/);
  });

  test("a time outside every step, a purge time a day off, a time of another step and two times of one step swapped fail, and times anywhere in their step pass", async () => {
    const { run } = await ready();
    // Windows set by hand, a few milliseconds each and the twins' clocks apart, so the test asks nothing of how long a request takes (M4B-SOL-03).
    const T = Date.parse("2026-12-07T12:00:00.000Z") + 0.25;
    run.craftWindows([
      [[T, T + 6], [T + 20, T + 26]],
      [[T + 1_000.5, T + 1_007], [T + 1_020, T + 1_027]],
    ]);
    const [wa, wb, next] = [run.window(0, 0), run.window(1, 0), run.window(1, 1)];
    const iso = (ms: number) => new Date(ms).toISOString();
    const [a1, a2, b1, b2] = [Math.ceil(wa[0]), Math.ceil(wa[0]) + 1, Math.ceil(wb[0]), Math.ceil(wb[0]) + 1];
    const answer = (body: unknown): Answer => ({ statusCode: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const DAY = 86_400_000;
    const PURGE = 30 * DAY;
    run.compare("in step", answer({ x: iso(a1), purge: iso(a1 + PURGE) }), answer({ x: iso(b2), purge: iso(b2 + PURGE) }));
    run.compare("in order", answer({ x: iso(a1), y: iso(a2) }), answer({ x: iso(b1), y: iso(b2) }));
    const seconds = (ms: number, micros: number) => `${Math.floor(ms / 1_000)}.${String((ms % 1_000) * 1_000 + micros).padStart(6, "0")}`;
    run.compare("a value's time in step", answer({ x: iso(a1), valueAt: seconds(a1, 422) }), answer({ x: iso(b1), valueAt: seconds(b1, 0) }));
    assert.throws(() => run.compare("a value's time an hour on", answer({ valueAt: seconds(a1, 422) }), answer({ valueAt: seconds(b1 + 3_600_000, 422) })), /the same body/);
    assert.throws(() => run.compare("an hour on", answer({ x: iso(a1) }), answer({ x: iso(b1 + 3_600_000) })), /the same body/);
    assert.throws(() => run.compare("a purge a day off", answer({ x: iso(a1), purge: iso(a1 + PURGE) }), answer({ x: iso(b1), purge: iso(b1 + PURGE + DAY) })), /the same body/);
    assert.throws(() => run.compare("a purge alone a day off", answer({ purge: iso(a1 + PURGE) }), answer({ purge: iso(b1 + PURGE + DAY) })), /the same body/);
    assert.throws(() => run.compare("another step", answer({ x: iso(a1) }), answer({ x: iso(Math.ceil(next[0])) })), /the same body/);
    assert.throws(() => run.compare("swapped", answer({ x: iso(a1), y: iso(a2) }), answer({ x: iso(b2), y: iso(b1) })), /the same body/);
  });

  test("two images whose bytes differ fail, though their texts read alike, and the same bytes pass (M4B2-ASTRA-02)", async () => {
    const { run } = await ready();
    const image = (bytes: number[]): Answer => {
      const rawPayload = Buffer.from(bytes);
      return { statusCode: 200, headers: { "content-type": "image/webp" }, body: rawPayload.toString(), rawPayload };
    };
    assert.equal(image([0xff]).body, image([0xfe]).body, "both read as U+FFFD");
    assert.throws(() => run.compare("ff and fe", image([0x52, 0xff]), image([0x52, 0xfe])), /the same bytes/);
    run.compare("the same bytes", image([0x52, 0xff]), image([0x52, 0xff]));
  });

  test("a request spent on a write device in one twin alone fails the drains of every device used", async () => {
    const { c, run } = await ready();
    await run.call("GET /api/campaigns/:id", `/api/campaigns/${c.campaign}`, c.viewer.reads);
    const device = c.viewer.writes[1]!;
    await run.call("POST /api/campaigns/:id/pages/:pageId/type", `${page(c, "bree1")}/type`, device, { type: "person" });
    await a.app.inject({ method: "GET", url: "/api/config", remoteAddress: device.ip, headers: { cookie: `hoard=${device.session!.token}` } });
    await assert.rejects(run.drainAll(c.campaign), /requests left on a device/);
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

  test("on a slow machine, no window ends inside a step or a drain, so each device has left what its steps did not spend", async () => {
    const { c, run } = await ready();
    // 10 seconds between any two reads of the clock. A step reads it more than once in each twin, so five steps would
    // outlast a window, and so would a drain. Held, five steps and the drain after them are one minute.
    let now = Date.now();
    await twinClock.from(
      () => (now += 10_000),
      async () => {
        const device = c.viewer.writes[0]!;
        for (let i = 0; i < 5; i++) await run.call("POST /api/campaigns/:id/pages/:pageId/type", `${page(c, "bree1")}/type`, device, { type: "person" });
        assert.equal(await run.drain(device, "writes", c.campaign), 115, "120 writes less the steps'");
        for (let i = 0; i < 5; i++) await run.call("GET /api/campaigns/:id", `/api/campaigns/${c.campaign}`, c.viewer.reads);
        assert.equal(await run.drain(c.viewer.reads, "requests", c.campaign), 595, "600 requests less the steps'");
      },
    );
  });

  test("a slow limit spent in one twin alone fails the next step", async () => {
    const { c, run } = await ready();
    await a.owner.query("insert into rate_events (key, at) values ($1, now())", [`pages:new:only-me:${c.accounts.bree}`]);
    await assert.rejects(run.call("GET /api/campaigns/:id", `/api/campaigns/${c.campaign}`, c.viewer.reads), /slow limits spent alike/);
  });
});

/**
 * Names in text after an alias (docs/design/m4-audiences.md, section 12's
 * Canaries row, D-261206-35, D-261206-43, OPUS-31): a text written before
 * an alias names the real name to a member who joins, rejoins or is
 * promoted later, and to every reader of a source once a party page's real
 * name is hidden again, unless every stored label holds the alias. Each
 * case builds its campaign through the routes as the app's role, on twin
 * A's app, and seeds as the owner only what no route writes yet: members,
 * their departures and promotions, a secret's party audience and a real
 * name's reveal and its hiding again. Every catalog route that reads is
 * then called as each reader, and no answer may hold the real name, while
 * the DMs, and a reader it was revealed to, read it where the design says.
 */
describe("no reader reads a real name in any text after an alias, whenever they joined and whatever was revealed and hidden again", () => {
  type Who = { id: string; session: { id: string; token: string } };
  type Page = { id: string; title: string; type: string; body: unknown; secrets: Array<{ id: string; body: unknown }>; bodyRev: number | null; fields: Record<string, unknown>; links: Record<string, { title: string }>; values?: unknown };
  const tag = () => randomBytes(5).toString("hex");
  const text = (t: string) => ({ type: "text", text: t });
  const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
  const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
  const secret = (id: string, ...blocks: unknown[]) => ({ type: "secret", attrs: { id }, content: blocks });
  const doc = (...content: unknown[]) => ({ type: "doc", content });

  /** A request as the browser sends it, on twin A's app, with a preview's header when one is named. */
  function ask(method: "GET" | "POST", url: string, who: Who, body?: unknown, preview?: string) {
    const headers: Record<string, string> = { "sec-fetch-site": "same-origin", cookie: `hoard=${who.session.token}`, [PAGE_SESSION_HEADER]: who.session.id };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (preview !== undefined) headers[PREVIEW_HEADER] = preview;
    return a.app.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  }

  async function ok<T>(res: ReturnType<typeof ask>, status = 200): Promise<T> {
    const answer = await res;
    assert.equal(answer.statusCode, status, answer.body);
    return answer.json<T>();
  }

  /**
   * A campaign of a DM, Bree and Corin as Players, Vale as a Viewer, a
   * Player who will leave and come back, a Viewer who will be promoted,
   * and an account that will join, each with a session of its own, and
   * the DM with two more for the previews' reads.
   */
  async function table() {
    const names = ["dm", "bree", "corin", "vale", "rejoiner", "promoted", "joiner", "dmAsJoiner", "dmAsParty"] as const;
    const accounts = ["dm", "bree", "corin", "vale", "rejoiner", "promoted", "joiner"] as const;
    const ids = Object.fromEntries(accounts.map((n) => [n, randomUUID()])) as Record<(typeof accounts)[number], string>;
    const who = Object.fromEntries(
      names.map((n) => [n, { id: ids[n.startsWith("dmAs") ? "dm" : (n as (typeof accounts)[number])], session: { id: randomUUID(), token: randomBytes(32).toString("base64url") } }]),
    ) as Record<(typeof names)[number], Who>;
    const campaign = randomUUID();
    const joined = new Date("2025-01-06T10:00:00.000Z");
    const world: SeedWorld = {
      accounts: accounts.map((n) => ({ id: ids[n], email: `${n}-${tag()}@example.com`, displayName: `${n} ${tag()}` })),
      sessions: names.map((n) => ({ id: who[n].session.id, account: who[n].id, token: who[n].session.token })),
      campaigns: [{ id: campaign, name: `Canary campaign ${tag()}`, createdBy: ids.dm, createdAt: joined }],
      members: (
        [
          ["dm", "dm"],
          ["bree", "player"],
          ["corin", "player"],
          ["vale", "viewer"],
          ["rejoiner", "player"],
          ["promoted", "viewer"],
        ] as const
      ).map(([n, role]) => ({ campaign, account: ids[n], role, joinedAt: joined })),
      departures: [],
      pages: [],
      fields: [],
      links: [],
      reveals: [],
    };
    await seedWorld(a.owner, world);
    return { who, campaign };
  }

  /**
   * Mira, a party person, and Spy, a person only the DMs read, each with a
   * real name that is a canary, mentioned in one sentence of the party's
   * Docks with Corvin, a party person, and again in a secret of Docks the
   * party reads, Spy in a party Letter's From and Mira in a party Quest's
   * giver, all written before any alias, so every stored label and
   * sentence first holds the real names.
   */
  async function written(t: Awaited<ReturnType<typeof table>>) {
    const base = `/api/campaigns/${t.campaign}/pages`;
    const made = async (type: string, title: string) => (await ok<{ page: Page }>(ask("POST", base, t.who.dm, { type, title }), 201)).page;
    const real = { mira: `Mira ${tag()}`, spy: `Spy ${tag()}` };
    const mira = await made("person", real.mira);
    const spy = await made("person", real.spy);
    const corvin = await made("person", `Corvin ${tag()}`);
    const docks = await made("place", `Docks ${tag()}`);
    const letter = await made("handout", `Letter ${tag()}`);
    const quest = await made("quest", `Quest ${tag()}`);
    for (const page of [mira, corvin, docks, letter, quest]) await ok(ask("POST", `${base}/${page.id}/audience`, t.who.dm, { audience: "party" }));
    const h = { mira: randomUUID(), corvin: randomUUID(), spy: randomUUID(), secretMira: randomUUID(), secretSpy: randomUUID(), secret: randomUUID() };
    const body = (names: { mira: string; spy: string }) =>
      doc(
        paragraph(text("Ask "), mention(h.mira, names.mira), text(" and "), mention(h.corvin, corvin.title), text(" and "), mention(h.spy, names.spy), text(" at dawn.")),
        secret(h.secret, paragraph(text("Only "), mention(h.secretMira, names.mira), text(" and "), mention(h.secretSpy, names.spy), text(" know."))),
      );
    const newLinks = { [h.mira]: mira.id, [h.corvin]: corvin.id, [h.spy]: spy.id, [h.secretMira]: mira.id, [h.secretSpy]: spy.id };
    await ok(ask("POST", `${base}/${docks.id}/body`, t.who.dm, { baseRev: 0, saveId: randomUUID(), doc: body(real), newLinks }));
    // Every secret a route makes is only the DMs' until milestone 4c's commit 4, so the party's is seeded.
    await a.owner.query("update page_secrets set audience = 'party' where page_id = $1 and id = $2", [docks.id, h.secret]);
    await ok(ask("POST", `${base}/${letter.id}/properties`, t.who.dm, { fields: { from: [{ pageId: spy.id }] } }));
    await ok(ask("POST", `${base}/${quest.id}/properties`, t.who.dm, { fields: { giver: [{ pageId: mira.id }] } }));
    const { rows } = await a.owner.query<{ n: number }>("select count(*)::int as n from page_links where campaign_id = $1 and label = any($2)", [t.campaign, [real.mira, real.spy]]);
    assert.equal(rows[0]!.n, 6, "every label first holds the real name");
    return { base, real, mira, spy, corvin, docks, letter, quest, h, body, pages: [mira, spy, corvin, docks, letter, quest] };
  }

  /** Sets an alias as the DM, through the properties route, which rewrites every label that links to the page. */
  async function alias(t: Awaited<ReturnType<typeof table>>, w: Awaited<ReturnType<typeof written>>, page: Page, name: string): Promise<void> {
    await ok(ask("POST", `${w.base}/${page.id}/properties`, t.who.dm, { alias: name }));
  }

  /**
   * Every catalog route that reads, as one reader, over every page of the
   * case: the campaign, each type's list by name and by last change, the
   * menu by words of every name, each page, its preview, Linked from and
   * history, the trash and Who knows what. Answers each answer by where it
   * came from.
   */
  async function everything(t: Awaited<ReturnType<typeof table>>, w: Awaited<ReturnType<typeof written>>, who: Who, preview?: string, more: string[] = []): Promise<Map<string, { statusCode: number; body: string }>> {
    const out = new Map<string, { statusCode: number; body: string }>();
    const get = async (url: string) => out.set(`GET ${url}`, await ask("GET", url, who, undefined, preview));
    await get(`/api/campaigns/${t.campaign}`);
    for (const type of ["type=person&", "type=place&", "type=handout&", "type=quest&", "", "limit=8&"]) for (const sort of ["name", "changed"]) await get(`${w.base}?${type}sort=${sort}`);
    const words = [...new Set([...Object.values(w.real), ...more].flatMap((n) => n.toLowerCase().split(" ")))];
    for (const q of ["", ...words]) out.set(`match ${q}`, await ask("POST", `${w.base}/match`, who, { q }, preview));
    for (const page of w.pages) for (const part of ["", "/preview", "/linked-from", "/history"]) await get(`${w.base}/${page.id}${part}`);
    await get(`/api/campaigns/${t.campaign}/trash`);
    await get(`/api/campaigns/${t.campaign}/who-knows-what?member=party`);
    for (const [where, res] of out) assert.ok(res.statusCode !== 500, `${where}: no server error (${res.body})`);
    return out;
  }

  /** That no answer holds any of `names`, nor the words that make each one its own, and no reader's page answer says there is more. */
  function clean(answers: ReadonlyMap<string, { statusCode: number; body: string }>, names: readonly string[], label: string): void {
    for (const [where, res] of answers) {
      for (const name of names) for (const word of [name, name.split(" ").at(-1)!]) assert.ok(!res.body.includes(word), `${label}, ${where}: the answer holds a real name (${res.body})`);
      if (res.statusCode === 200 && where.startsWith("GET ") && /\/pages\/[0-9a-f-]{36}$/.test(where)) assert.equal(JSON.parse(res.body).page.values, undefined, `${label}, ${where}: no reader learns there is more`);
    }
  }

  /** Each mention's text in a document, by handle. */
  function mentionTexts(node: unknown, out = new Map<string, string>()): Map<string, string> {
    if (typeof node !== "object" || node === null) return out;
    const n = node as { type?: string; attrs?: { link?: string; text?: string }; content?: unknown[] };
    if (n.type === "pageMention" && n.attrs?.link) out.set(n.attrs.link, n.attrs.text ?? "");
    for (const child of n.content ?? []) mentionTexts(child, out);
    return out;
  }

  /** That no stored row of the campaign holds a real name but its own true value: titles, bodies, Yjs states, secrets, fields, labels and sentences. */
  async function storedClean(campaign: string, names: readonly string[]): Promise<void> {
    for (const name of names) {
      const { rows } = await a.owner.query<{ held: string }>(
        `select 'page ' || id as held from pages where campaign_id = $1 and (title like '%' || $2 || '%' or body::text like '%' || $2 || '%' or position(convert_to($2, 'UTF8') in coalesce(body_ydoc, ''::bytea)) > 0)
         union all select 'secret ' || id from page_secrets where campaign_id = $1 and body::text like '%' || $2 || '%'
         union all select 'field ' || key from page_fields where campaign_id = $1 and value::text like '%' || $2 || '%'
         union all select 'link ' || id from page_links where campaign_id = $1 and (label like '%' || $2 || '%' or sentence like '%' || $2 || '%')`,
        [campaign, name],
      );
      assert.deepEqual(rows, [], `no stored text holds ${name}`);
    }
  }

  test("a member who joins, rejoins or is promoted after an alias reads no real name in any body, pages field, excerpt, sentence or match, and no stored text or Yjs state holds one (D-261206-43)", async () => {
    const t = await table();
    const w = await written(t);
    // The Player who comes back read the real names once, and leaves before the alias.
    assert.equal((await ok<{ page: Page }>(ask("GET", `${w.base}/${w.mira.id}`, t.who.rejoiner))).page.title, w.real.mira);
    await a.owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [t.campaign, t.who.rejoiner.id]);
    const names = { mira: `The Harbormaster ${tag()}`, spy: `The Stranger ${tag()}` };
    await alias(t, w, w.mira, names.mira);
    await alias(t, w, w.spy, names.spy);
    await a.owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player'), ($1, $3, 'player')", [t.campaign, t.who.joiner.id, t.who.rejoiner.id]);
    await a.owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [t.campaign, t.who.promoted.id]);
    await storedClean(t.campaign, Object.values(w.real));

    // The DMs read every real name, in each mention's link, the menu and Linked from (sections 5.10 and 5.11), while
    // each mention's text in the document is its stored label, the alias (M4C3-OPUS-1).
    const dm = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.docks.id}`, t.who.dm));
    assert.deepEqual([...mentionTexts(dm.page.body)], [[w.h.mira, names.mira], [w.h.corvin, w.corvin.title], [w.h.spy, names.spy]], "a DM's document holds each stored label");
    assert.deepEqual([dm.page.links[w.h.mira]?.title, dm.page.links[w.h.spy]?.title], [w.real.mira, w.real.spy], "a DM reads each real name in the link map");
    assert.equal((await ok<{ page: Page }>(ask("GET", `${w.base}/${w.mira.id}`, t.who.dm))).page.title, w.real.mira);
    const found = await ok<{ pages: Array<{ id: string; title: string; text: string }> }>(ask("POST", `${w.base}/match`, t.who.dm, { q: w.real.spy.split(" ")[1] }));
    assert.deepEqual(found.pages.map((p) => [p.id, p.title, p.text]), [[w.spy.id, w.real.spy, names.spy]], "a DM finds a page by its real name, and a mention picked there stores the alias");
    const dmLinked = await ok<{ links: Array<{ sentence: string }> }>(ask("GET", `${w.base}/${w.corvin.id}/linked-from`, t.who.dm));
    assert.deepEqual(dmLinked.links.map((l) => l.sentence), [`Ask ${w.real.mira} and ${w.corvin.title} and ${w.real.spy} at dawn.`]);

    const readers: Array<[string, Who, string?]> = [
      ["the joiner", t.who.joiner],
      ["the rejoiner", t.who.rejoiner],
      ["the promoted Player", t.who.promoted],
      ["Bree", t.who.bree],
      ["Vale", t.who.vale],
      ["the DM previewing the joiner", t.who.dmAsJoiner, t.who.joiner.id],
      ["the DM previewing the party", t.who.dmAsParty, PREVIEW_PARTY],
    ];
    for (const [label, who, preview] of readers) {
      clean(await everything(t, w, who, preview, Object.values(names)), Object.values(w.real), label);
      // Each mention reads as the alias: Mira's as the title the reader reads, Spy's as its stored label, the alias since the rewrite.
      const docks = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.docks.id}`, who, undefined, preview));
      assert.deepEqual([...mentionTexts(docks.page.body)], [[w.h.mira, names.mira], [w.h.corvin, w.corvin.title], [w.h.spy, names.spy]], `${label} reads each alias in the body`);
      assert.deepEqual([...mentionTexts(docks.page.secrets[0]?.body)], [[w.h.secretMira, names.mira], [w.h.secretSpy, names.spy]], `${label} reads each alias in the secret`);
      const letter = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.letter.id}`, who, undefined, preview));
      assert.deepEqual((letter.page.fields.from as Array<{ text: string }>).map((e) => e.text), [names.spy], `${label} reads the alias in a pages field`);
      const linked = await ok<{ links: Array<{ sentence: string }> }>(ask("GET", `${w.base}/${w.corvin.id}/linked-from`, who, undefined, preview));
      assert.deepEqual(linked.links.map((l) => l.sentence), [`Ask ${names.mira} and ${w.corvin.title} and ${names.spy} at dawn.`], `${label} reads each alias in a neighbor's sentence`);
    }
    const lines = a.log.text;
    for (const name of Object.values(w.real)) assert.ok(!lines.includes(name), "no log line holds a real name");
  });

  test("after a party page's real name is revealed, a DM saves a source, the name is hidden again and the page hidden, no reader of a source reads it and no stored text holds it (OPUS-31)", async () => {
    const t = await table();
    const w = await written(t);
    const names = { mira: `The Harbormaster ${tag()}`, spy: `The Stranger ${tag()}` };
    await alias(t, w, w.mira, names.mira);
    await alias(t, w, w.spy, names.spy);
    // Revealed to the party, as the audience route reveals it, so Bree reads the real name wherever the page's name shows.
    await a.owner.query("update page_true_values set audience = 'party' where page_id = $1 and part = 'title'", [w.mira.id]);
    const mira = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.mira.id}`, t.who.bree));
    assert.equal(mira.page.title, w.real.mira, "Bree reads the real name revealed to her");
    const docks = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.docks.id}`, t.who.bree));
    assert.equal(mentionTexts(docks.page.body).get(w.h.mira), names.mira, "each mention's text is its stored label");
    assert.equal(docks.page.links[w.h.mira]?.title, w.real.mira, "and the link map draws the real name");
    const found = await ok<{ pages: Array<{ id: string; title: string; text: string }> }>(ask("POST", `${w.base}/match`, t.who.bree, { q: w.real.mira.split(" ")[1] }));
    assert.deepEqual(found.pages.map((p) => [p.id, p.title, p.text]), [[w.mira.id, w.real.mira, names.mira]], "and finds it by the real name, a mention picked there storing the alias");
    const linked = await ok<{ links: Array<{ sentence: string }> }>(ask("GET", `${w.base}/${w.corvin.id}/linked-from`, t.who.bree));
    assert.deepEqual(linked.links.map((l) => l.sentence), [`Ask ${w.real.mira} and ${w.corvin.title} and ${names.spy} at dawn.`]);

    // The DM's editor holds the real names it reads, and sends them, with a new mention typed as the real name.
    const read = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.docks.id}`, t.who.dm));
    const again = randomUUID();
    const sent = w.body(w.real) as { content: unknown[] };
    sent.content.push(paragraph(text("Again "), mention(again, w.real.mira), text(".")));
    await ok(ask("POST", `${w.base}/${w.docks.id}/body`, t.who.dm, { baseRev: read.page.bodyRev, saveId: randomUUID(), doc: sent, newLinks: { [again]: w.mira.id } }));
    await ok(ask("POST", `${w.base}/${w.quest.id}/properties`, t.who.dm, { fields: { giver: [{ pageId: w.mira.id }] } }));
    await storedClean(t.campaign, Object.values(w.real));

    // Hide again, as the audience route hides it, then the page itself from everyone but the DMs, so each reader of a source reads its stored labels.
    await a.owner.query("update page_true_values set audience = 'dms' where page_id = $1 and part = 'title'", [w.mira.id]);
    await ok(ask("POST", `${w.base}/${w.mira.id}/audience`, t.who.dm, { audience: "dms" }));
    await storedClean(t.campaign, Object.values(w.real));
    const readers: Array<[string, Who, string?]> = [
      ["Bree", t.who.bree],
      ["Corin", t.who.corin],
      ["Vale", t.who.vale],
      ["the DM previewing Bree", t.who.dmAsJoiner, t.who.bree.id],
      ["the DM previewing the party", t.who.dmAsParty, PREVIEW_PARTY],
    ];
    for (const [label, who, preview] of readers) {
      clean(await everything(t, w, who, preview, Object.values(names)), Object.values(w.real), label);
      const page = await ok<{ page: Page }>(ask("GET", `${w.base}/${w.docks.id}`, who, undefined, preview));
      assert.deepEqual([...mentionTexts(page.page.body)], [[w.h.mira, names.mira], [w.h.corvin, w.corvin.title], [w.h.spy, names.spy], [again, names.mira]], `${label} reads the stored alias in each mention`);
      const sentences = await ok<{ links: Array<{ sentence: string }> }>(ask("GET", `${w.base}/${w.corvin.id}/linked-from`, who, undefined, preview));
      assert.deepEqual(sentences.links.map((l) => l.sentence), [`Ask ${names.mira} and ${w.corvin.title} and ${names.spy} at dawn.`], `${label} reads the stored alias in a neighbor's sentence`);
    }
    const lines = a.log.text;
    for (const name of Object.values(w.real)) assert.ok(!lines.includes(name), "no log line holds a real name");
  });
});
