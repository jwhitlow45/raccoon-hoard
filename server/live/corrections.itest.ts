import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import type { BodyJson } from "#shared/editor/check.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { correctJson, planCorrections } from "./corrections.ts";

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
    planCorrections(tx, campaign, page, null, [{ doc: "body", json: body }, { doc: secret, json: { type: "doc", content: [p(mention(stored, "Mira"))] } }], { [fresh]: mira, [unread]: hidden, [freshLink]: mira, [unreadLink]: hidden }),
  );
  assert.ok(plans !== "invalid");
  const corrected = correctJson(body, plans.get("body")!, true);
  assert.deepEqual(corrected.json.content, [p(mention(stored, "Mira Vell"), mention(fresh, "Mira Vell")), p(linked("the inn", freshLink), { type: "text", text: "far away" }), image(ours), image(used)]);
  assert.deepEqual(new Set(corrected.removed.handles), new Set([detached, unread, unknown, unreadLink]));
  assert.deepEqual(corrected.removed.images, [theirs]);
  assert.deepEqual(correctJson({ type: "doc", content: [p(mention(stored, "Mira"))] }, plans.get(secret)!, false).json.content, [p(mention(stored, "Mira Vell"))], "a secret's mention takes the row's label too");
});
