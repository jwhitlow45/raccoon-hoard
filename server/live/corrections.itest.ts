import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import type { BodyJson } from "#shared/editor/check.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { renewedHandle } from "#shared/editor/renewal.ts";
import { correctJson, handleKinds, planCorrections } from "./corrections.ts";

/**
 * The corrections an edit's parts take, read under the editor's scope as a
 * save reads them (docs/design/m5-coediting.md, section 5.7, Appendix L
 * step 5).
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
});

after(async () => {
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

const p = (...content: unknown[]) => ({ type: "paragraph", content });
const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
const linked = (text: string, link: string) => ({ type: "text", text, marks: [{ type: "pageLink", attrs: { link } }] });
const image = (asset: string) => ({ type: "image", attrs: { asset, alt: "" } });

async function linkRow(campaign: string, page: string, handle: string, target: string | null, label: string | null, detached = false): Promise<void> {
  await owner.query(
    `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label, detached_at)
     values ($1, $2, $3, 'body', $4, '', 0, 0, $5, case when $6 then now() end)`,
    [page, handle, campaign, target, label, detached],
  );
}

test("a part's corrections: stored labels set back, a new handle labeled, an unlabeled or unreadable mention removed, a refused page link turned to text, and an image outside the budget removed", async () => {
  const [dm, player] = [await insertAccount(owner), await insertAccount(owner)];
  const campaign = await seedCampaign(owner, [
    [dm, "dm"],
    [player, "player"],
  ]);
  const elsewhere = await seedCampaign(owner, [[dm, "dm"]]);
  const page = await insertPage(owner, { campaign, title: "Harbor" });
  const mira = await insertPage(owner, { campaign, title: "Mira Vell" });
  const hidden = await insertPage(owner, { campaign: elsewhere, title: "Elsewhere" });
  const [stored, detached, fresh, unread, unknown, freshLink, unreadLink] = Array.from({ length: 7 }, () => randomUUID()) as [string, string, string, string, string, string, string];
  await linkRow(campaign, page, stored, mira, "Mira Vell");
  await linkRow(campaign, page, detached, null, null, true);
  const [ours, used, theirs] = [await insertImage(owner, { campaign }), await insertImage(owner, { campaign, owner: player }), await insertImage(owner, { campaign, owner: player })];
  await insertUse(owner, campaign, page, used);

  const body: BodyJson = {
    type: "doc",
    content: [p(mention(stored, "Mira typed"), mention(detached, "Old"), mention(fresh, "mira vell"), mention(unread, "Hidden"), mention(unknown, "Nobody")), p(linked("the inn", freshLink), linked("far away", unreadLink)), image(ours), image(used), image(theirs)],
  };
  const secret = "55555555-5555-4555-8555-555555555555";
  const plans = await withScope(pool, { account: dm, campaign }, (tx) =>
    planCorrections(tx, campaign, page, null, [{ doc: "body", json: body }, { doc: secret, json: { type: "doc", content: [p(mention(stored, "Mira"))] } }], { [fresh]: mira, [unread]: hidden, [freshLink]: mira, [unreadLink]: hidden }, { order: ["body", secret], unchanged: new Map(), unstored: new Map() }, null),
  );
  assert.ok(plans !== "invalid");
  const corrected = correctJson(body, plans.get("body")!, null);
  assert.deepEqual(corrected.json.content, [p(mention(stored, "Mira Vell"), mention(fresh, "Mira Vell")), p(linked("the inn", freshLink), { type: "text", text: "far away" }), image(ours), image(used)]);
  assert.deepEqual(new Set(corrected.removed.handles), new Set([detached, unread, unknown, unreadLink]));
  assert.deepEqual(corrected.removed.images, [theirs]);
  assert.deepEqual(correctJson({ type: "doc", content: [p(mention(stored, "Mira"))] }, plans.get(secret)!, null).json.content, [p(mention(stored, "Mira Vell"))], "a secret's mention takes the row's label too");
});

test("a handle an earlier edit added or renewed counts as a row until a store writes it, and a renewal in a part the edit left unchanged gives that part a plan with its rows' labels (EDIT-FABLE-4, EDIT-FABLE-5)", async () => {
  const dm = await insertAccount(owner);
  const campaign = await seedCampaign(owner, [[dm, "dm"]]);
  const page = await insertPage(owner, { campaign, title: "Harbor" });
  const mira = await insertPage(owner, { campaign, title: "Mira Vell" });
  const [added, addedLink, shared] = [randomUUID(), randomUUID(), randomUUID()];
  await linkRow(campaign, page, shared, mira, "Mira Vell");
  const [earlier, later] = ["55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
  const body: BodyJson = { type: "doc", content: [p(mention(added, "Typed again"), linked("the inn", addedLink))] };
  const laterJson: BodyJson = { type: "doc", content: [p(mention(shared, "Mira"))] };
  const parts = [
    { doc: "body", json: body },
    { doc: earlier, json: { type: "doc", content: [p(mention(shared, "Mira"))] } as BodyJson },
  ];
  const plan = (unstored: Map<string, { label: string | null; secret: string | null }>, order = ["body", earlier, later]) =>
    withScope(pool, { account: dm, campaign }, (tx) => planCorrections(tx, campaign, page, null, parts, {}, { order, unchanged: new Map([[later, handleKinds(laterJson)]]), unstored }, null));

  const plans = await plan(
    new Map([
      [added, { label: "Mira Vell", secret: null }],
      [addedLink, { label: null, secret: null }],
    ]),
  );
  assert.ok(plans !== "invalid");
  assert.deepEqual(correctJson(body, plans.get("body")!, null).json, { type: "doc", content: [p(mention(added, "Mira Vell"), linked("the inn", addedLink))] }, "the unstored mention takes its label, and the page link stays");
  assert.deepEqual([...plans.keys()].sort(), ["body", earlier, later].sort(), "the unchanged secret the renewal lands in has a plan");
  const renewed = renewedHandle(shared, later);
  assert.deepEqual(correctJson(laterJson, plans.get(later)!, null).json, { type: "doc", content: [p(mention(renewed, "Mira Vell"))] }, "renewed under the row's label");
  assert.equal(plans.get(earlier)!.renew, undefined, "the earlier secret keeps its handle");
  const swapped = await plan(new Map(), ["body", later, earlier]);
  assert.ok(swapped !== "invalid");
  assert.deepEqual(swapped.get(earlier)!.renew, new Map([[shared, renewedHandle(shared, earlier)]]), "a changed secret after the unchanged one renews");
  assert.equal(swapped.has(later), false, "and the unchanged one needs no plan");

  const forgotten = await plan(new Map());
  assert.ok(forgotten !== "invalid");
  const lost = correctJson(body, forgotten.get("body")!, null);
  assert.deepEqual(lost.json, { type: "doc", content: [p(linked("the inn", addedLink))] }, "without the room's unstored handles the mention would go");
  assert.deepEqual(lost.removed.handles, [added]);
});
