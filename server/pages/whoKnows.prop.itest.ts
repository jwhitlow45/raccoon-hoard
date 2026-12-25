import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { COVER_POINT_STEPS, type ListCover } from "#shared/pages.ts";
import type { KnowsEntry } from "#shared/whoKnows.ts";
import { changeAudience } from "../audiences/audiences.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { asShown } from "../fixtures/asShown.ts";
import { insertAccount, insertImage, insertPage, insertSecret, insertTrueValue, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import type { PageDeps } from "./pages.ts";
import { projectProperties, projectWhoKnows } from "./project.ts";

/**
 * **Who knows what** against a model over random campaigns
 * (docs/design/m4-audiences.md, section 5.5 and section 12's History and
 * Who knows what row, D-261206-39, OPUS-20). Each case makes a campaign
 * with a DM, other accounts of random roles and DM pages, then runs random
 * steps: shares and hides through `changeAudience()` as the DM, the
 * audience route's own writer, members joining, leaving, coming back and
 * changing role, pages moved to the trash and back, and the oldest kept
 * change of a page trimmed as the trims would. Every list, each current
 * Player's and the party's, read through `projectWhoKnows()` as the DM
 * under the policies, must equal the model's. Since milestone 4c each page
 * holds a secret, a real name and a Status only some read, which reveals
 * and hides through the same writer change, and a step deletes a page's
 * Status, so its entry goes and its history with it, and another gives the
 * page a new Status, which starts with no history (section 5.12, and the
 * As built of milestone 4c's commit 4's review fixes). Its invariants:
 *
 * - **Reads now** is exactly the DM pages outside the trash whose current audience is the party's, or chosen Players' naming the member, whatever history holds, so a page read now is never missing (D-261206-39).
 * - **A Player's list leaves out what the party reads now**, page or item, which the party's own list holds, and `counts` says how many entries each part of a list holds.
 * - **Its date** is the newest kept change that let the member read the page when the one before did not, unless a kept change since took it away, else none, "Shared before the history kept".
 * - **No longer reads** is exactly the other DM pages a kept change let the member read on either side, each dated by the newest such change, hidden when that change took it away.
 * - **The party's changes count for every Player**, those who joined after them and those who left and came back included.
 * - **The order** is what they read now, then what they no longer read, each newest first, then by the entry's key, and each entry's audience is its own, the page's or the item's.
 * - **An item** is read now exactly while its page and its own audience both let the member read it, dated by its own changes, and listed as no longer read only while its page holds it and, replaying the page's and the item's kept changes in `seq` order, both let the member read at one point (M4C4-ASTRA-06).
 * - **Each entry's cover** is its page's, as the DM reads it, set, moved and removed among the steps (docs/design/m4b-covers.md, section 12's Projection row).
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 6;
const PAGES = 4;
type Role = "dm" | "player" | "viewer";
type Side = { kind: "dms" | "party" | "chosen"; readers: number[] };
type ItemKind = "page" | "secret" | "title" | "field";
type ModelItem = { kind: Exclude<ItemKind, "page">; key: string; audience: Side };
type ModelPage = { id: string; audience: Side; trashed: boolean; cover: ListCover | null; items: ModelItem[] };
type ModelChange = { page: string; item: ItemKind; key: string; seq: number; from: Side; to: Side };
const ITEMS = ["page", "secret", "title", "field"] as const;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
let accounts: string[];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url });
  accounts = [];
  for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner, { displayName: `Account ${i}` }));
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** The audience route's own needs: a disk with room and budgets past what a case writes. Its rate limits are a route's, never reached here. */
const DEPS: PageDeps = {
  limits: null as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 5_000, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
};

const roleShape = fc.option(fc.constantFrom<Role>("dm", "player", "viewer"), { nil: null });

const stepShape = fc.oneof(
  {
    weight: 7,
    arbitrary: fc.record({ kind: fc.constant("share" as const), page: fc.nat({ max: PAGES - 1 }), item: fc.constantFrom(...ITEMS), to: fc.constantFrom<Side["kind"]>("dms", "party", "chosen"), mask: fc.nat({ max: (1 << ACCOUNTS) - 1 }) }),
  },
  // A page's Status only some read deleted, its history with it, as Remove does, and a new one only the DMs read added.
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("unvalue" as const), page: fc.nat({ max: PAGES - 1 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("revalue" as const), page: fc.nat({ max: PAGES - 1 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("role" as const), account: fc.integer({ min: 1, max: ACCOUNTS - 1 }), role: roleShape }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("trash" as const), page: fc.nat({ max: PAGES - 1 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("trim" as const), page: fc.nat({ max: PAGES - 1 }) }) },
  // A cover set or moved to one of the campaign's two DM images at a point, or removed, as the owner.
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("cover" as const), page: fc.nat({ max: PAGES - 1 }), image: fc.option(fc.nat({ max: 1 }), { nil: null }), x: fc.nat({ max: COVER_POINT_STEPS }), y: fc.nat({ max: COVER_POINT_STEPS }) }) },
);
type Step = typeof stepShape extends fc.Arbitrary<infer S> ? S : never;

/** Whether a side of a change, or a page's audience, lets the member read it: an account by place, or the party. */
function lets(side: Side, who: number | "party"): boolean {
  return side.kind === "party" || (who !== "party" && side.kind === "chosen" && side.readers.includes(who));
}

const same = (a: Side, b: Side) => a.kind === b.kind && a.readers.join() === b.readers.join();

/** What the model expects of one entry, without its time, which the database's clock wrote. */
type Expected = {
  entry: string;
  item: ItemKind;
  key: string;
  pageId: string;
  reads: boolean;
  trashed: boolean;
  audience: Side;
  change: { page: string; seq: number; hidden: boolean; via: string } | null;
  cover: ListCover | null;
};

/** An entry's key, as `after` sends it back: the page's ID, or the page's ID with its item. */
const entryKey = (page: string, item: ItemKind, key: string) => (item === "page" ? page : `${page}/${item}/${key}`);

/**
 * Whether a page and one of its items let the member read both at one
 * point, replayed point by point over every kept change of either in `seq`
 * order rather than by the statement's overlapping stretches: at the start
 * and after each change, each reads as the change at or before that point
 * left it, else as the first change after it found it, else as it stands
 * now (M4C4-ASTRA-06).
 */
function bothReached(p: ModelPage, it: ModelItem, history: readonly ModelChange[], who: number | "party"): boolean {
  const pageChanges = history.filter((c) => c.page === p.id && c.item === "page").sort((a, b) => a.seq - b.seq);
  const itemChanges = history.filter((c) => c.page === p.id && c.item === it.kind && c.key === it.key).sort((a, b) => a.seq - b.seq);
  const at = (changes: readonly ModelChange[], now: Side, s: number): Side => changes.filter((c) => c.seq <= s).at(-1)?.to ?? changes.find((c) => c.seq > s)?.from ?? now;
  return [0, ...pageChanges.map((c) => c.seq), ...itemChanges.map((c) => c.seq)].some((s) => lets(at(pageChanges, p.audience, s), who) && lets(at(itemChanges, it.audience, s), who));
}

/** The model's list for one member: walked change by change, newest first, rather than the statement's maxima. */
function modelList(pages: readonly ModelPage[], history: readonly ModelChange[], who: number | "party"): Expected[] {
  const out: Expected[] = [];
  for (const p of pages) {
    const pageReads = !p.trashed && lets(p.audience, who);
    for (const it of [{ kind: "page" as const, key: "", audience: p.audience }, ...p.items]) {
      const kept = history.filter((c) => c.page === p.id && c.item === it.kind && c.key === it.key && (lets(c.from, who) || lets(c.to, who))).sort((a, b) => b.seq - a.seq);
      const reads = pageReads && lets(it.audience, who);
      if (who !== "party" && !p.trashed && lets(p.audience, "party") && lets(it.audience, "party")) continue;
      let dating: ModelChange | null = null;
      if (reads) {
        for (const c of kept) {
          if (lets(c.from, who) && !lets(c.to, who)) break;
          if (lets(c.to, who) && !lets(c.from, who)) {
            dating = c;
            break;
          }
        }
      } else {
        // An item someone was shown while they could not read its page is not theirs to remember.
        if (kept.length === 0 || (it.kind !== "page" && !bothReached(p, it, history, who))) continue;
        dating = kept[0]!;
      }
      const hidden = dating !== null && lets(dating.from, who) && !lets(dating.to, who);
      out.push({
        entry: entryKey(p.id, it.kind, it.key),
        item: it.kind,
        key: it.key,
        pageId: p.id,
        reads,
        trashed: p.trashed,
        audience: it.audience,
        change: dating === null ? null : { page: dating.page, seq: dating.seq, hidden, via: hidden ? dating.from.kind : dating.to.kind },
        cover: p.cover,
      });
    }
  }
  return out;
}

test("every Player's list and the party's equal the model's, through shares, hides, members coming and going, the trash and trimmed history", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(roleShape, { minLength: ACCOUNTS - 1, maxLength: ACCOUNTS - 1 }), fc.array(stepShape, { minLength: 1, maxLength: 14 }), async (startRoles, steps: Step[]) => {
      const campaign = randomUUID();
      const roles: Array<Role | null> = ["dm", ...startRoles];
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Who knows campaign', $2)", [campaign, accounts[0]]);
      for (const [i, role] of roles.entries()) if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, accounts[i], role]);
      const pages: ModelPage[] = [];
      for (let i = 0; i < PAGES; i++) {
        const id = await insertPage(owner, { campaign, textBytes: 0 });
        // Each page's secret, real name and Status only the DMs read to start, as every new item is.
        const secret = await insertSecret(owner, { campaign, page: id });
        await insertTrueValue(owner, { campaign, page: id, part: "title", value: `Real name ${i}` });
        await insertTrueValue(owner, { campaign, page: id, part: "status", value: "dead" });
        const dms = (): Side => ({ kind: "dms", readers: [] });
        const items: ModelItem[] = [
          { kind: "secret", key: secret, audience: dms() },
          { kind: "title", key: "", audience: dms() },
          { kind: "field", key: "status", audience: dms() },
        ];
        pages.push({ id, audience: dms(), trashed: false, cover: null, items });
      }
      // Two images of the DMs' budget, each its own size, for the covers the steps set.
      const images = [
        { id: await insertImage(owner, { campaign, createdBy: accounts[0], width: 640, height: 480 }), width: 640, height: 480 },
        { id: await insertImage(owner, { campaign, createdBy: accounts[0], width: 300, height: 1_200 }), width: 300, height: 1_200 },
      ];
      // A Player's own page and a DM's, which no list may name.
      const player = roles.findIndex((r) => r === "player");
      if (player > 0) await insertPage(owner, { campaign, owner: accounts[player] });
      await insertPage(owner, { campaign, owner: accounts[0] });
      const history: ModelChange[] = [];
      const dm = { account: accounts[0]!, campaign };

      for (const step of steps) {
        if (step.kind === "share") {
          const page = pages[step.page]!;
          const players = roles.flatMap((r, i) => (r === "player" && step.mask & (1 << i) ? [i] : []));
          if (step.to === "chosen" && players.length === 0) continue;
          const target = step.item === "page" ? null : page.items.find((it) => it.kind === step.item);
          if (target === undefined) continue;
          const was = target === null ? page.audience : target.audience;
          const to: Side = { kind: step.to, readers: step.to === "chosen" ? players : [] };
          const ids = to.readers.map((i) => accounts[i]!);
          const item = target === null ? { kind: "page" as const } : target.kind === "secret" ? { kind: "secret" as const, id: target.key } : target.kind === "title" ? { kind: "title" as const } : { kind: "field" as const, key: target.key };
          const changed = await withScope(app, dm, async (tx) => changeAudience(tx, DEPS, dm, page.id, asShown((await projectProperties(tx, campaign, page.id))?.properties ?? null, { audience: to.kind, readers: ids, item })));
          // The model keeps readers in account order and the database in ID order, so compare as sets.
          assert.equal(changed === null, same({ ...was, readers: [...was.readers].sort() }, { ...to, readers: [...to.readers].sort() }));
          if (changed === null) continue;
          // One past the page's highest kept, as the route numbers it, so a page whose every change was trimmed starts again at 1.
          const seq = Math.max(0, ...history.filter((c) => c.page === page.id).map((c) => c.seq)) + 1;
          history.push({ page: page.id, item: step.item, key: target === null ? "" : target.key, seq, from: was, to });
          if (target === null) page.audience = to;
          else target.audience = to;
        } else if (step.kind === "unvalue") {
          const page = pages[step.page]!;
          await owner.query("delete from page_true_values where page_id = $1 and part = 'status'", [page.id]);
          page.items = page.items.filter((it) => it.kind !== "field");
          for (let i = history.length - 1; i >= 0; i--) if (history[i]!.page === page.id && history[i]!.item === "field") history.splice(i, 1);
        } else if (step.kind === "revalue") {
          const page = pages[step.page]!;
          if (page.items.some((it) => it.kind === "field")) continue;
          await insertTrueValue(owner, { campaign, page: page.id, part: "status", value: "missing" });
          page.items.push({ kind: "field", key: "status", audience: { kind: "dms", readers: [] } });
        } else if (step.kind === "role") {
          const was = roles[step.account];
          if (step.role === null) await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, accounts[step.account]]);
          else await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3) on conflict (campaign_id, account_id) do update set role = excluded.role", [campaign, accounts[step.account], step.role]);
          roles[step.account] = step.role;
          // A member who stops being a Player leaves every reader list, with no history, and an emptied list falls back to only you (D-261206-3).
          if (was === "player" && step.role !== "player") {
            const forget = (side: Side): Side => {
              if (side.kind !== "chosen") return side;
              const readers = side.readers.filter((r) => r !== step.account);
              return readers.length === 0 ? { kind: "dms", readers: [] } : { kind: "chosen", readers };
            };
            for (const p of pages) {
              p.audience = forget(p.audience);
              for (const it of p.items) it.audience = forget(it.audience);
            }
          }
        } else if (step.kind === "cover") {
          const page = pages[step.page]!;
          await owner.query("delete from asset_uses where page_id = $1 and part = 'cover'", [page.id]);
          const image = step.image === null ? null : images[step.image]!;
          if (image !== null) {
            await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, $4, $5, 'A cover')", [campaign, page.id, image.id, step.x, step.y]);
          }
          page.cover = image === null ? null : { id: image.id, width: image.width, height: image.height, x: step.x / COVER_POINT_STEPS, y: step.y / COVER_POINT_STEPS };
        } else if (step.kind === "trash") {
          const page = pages[step.page]!;
          page.trashed = !page.trashed;
          await owner.query("update pages set trashed_at = case when $2 then now() end, trashed_by = case when $2 then $3::uuid end where id = $1", [page.id, page.trashed, accounts[0]]);
        } else {
          const page = pages[step.page]!;
          const oldest = history.filter((c) => c.page === page.id).sort((a, b) => a.seq - b.seq)[0];
          if (!oldest) continue;
          await owner.query("delete from reveals where page_id = $1 and seq = $2", [page.id, oldest.seq]);
          history.splice(history.indexOf(oldest), 1);
        }
      }

      // The model's history and pages are the database's, so what follows compares the lists alone.
      const stored = (
        await owner.query<{ page_id: string; item: string; key: string; seq: number; from_audience: string; from_readers: string[]; to_audience: string; to_readers: string[]; at: Date }>(
          "select page_id, item, coalesce(secret_id::text, field_key, '') as key, seq, from_audience, from_readers, to_audience, to_readers, at from reveals where campaign_id = $1",
          [campaign],
        )
      ).rows;
      const ids = (side: Side) => side.readers.map((i) => accounts[i]!).sort();
      assert.deepEqual(
        stored.map((r) => JSON.stringify([r.page_id, r.item, r.key, r.seq, r.from_audience, r.from_readers, r.to_audience, r.to_readers])).sort(),
        history.map((c) => JSON.stringify([c.page, c.item, c.key, c.seq, c.from.kind, ids(c.from), c.to.kind, ids(c.to)])).sort(),
      );
      for (const p of pages) {
        const row = (await owner.query<{ audience: string; readers: string[] }>("select audience, readers from pages where id = $1", [p.id])).rows[0]!;
        assert.deepEqual([row.audience, row.readers], [p.audience.kind, ids(p.audience)]);
      }
      const at = new Map(stored.map((r) => [`${r.page_id} ${r.seq}`, r.at]));

      const members: Array<number | "party"> = ["party", ...roles.flatMap((r, i) => (r === "player" ? [i] : []))];
      for (const who of members) {
        const got = await withScope(app, dm, (tx) => projectWhoKnows(tx, campaign, who === "party" ? null : accounts[who]!));
        assert.ok(got !== "no_cursor" && got !== "not_a_player");
        assert.equal(got.after, null);
        assert.deepEqual(got.counts, { reads: got.entries.filter((e) => e.reads).length, hidden: got.entries.filter((e) => !e.reads).length });
        const expected = modelList(pages, history, who)
          .map((e) => ({ ...e, at: e.change === null ? null : at.get(`${e.change.page} ${e.change.seq}`)! }))
          .sort((a, b) => (a.reads !== b.reads ? (a.reads ? -1 : 1) : (b.at?.getTime() ?? -Infinity) - (a.at?.getTime() ?? -Infinity) || (a.entry < b.entry ? -1 : 1)));
        const shape = (e: KnowsEntry) => ({
          entry: e.entry,
          item: e.item,
          key: e.secretId ?? e.key ?? "",
          pageId: e.pageId,
          reads: e.reads,
          trashed: e.trashed,
          audience: { kind: e.audience.kind, readers: (e.audience.readers ?? []).map((r) => r.id).sort() },
          change: e.change,
          cover: e.cover,
        });
        assert.deepEqual(
          got.entries.map(shape),
          expected.map((e) => ({
            entry: e.entry,
            item: e.item,
            key: e.key,
            pageId: e.pageId,
            reads: e.reads,
            trashed: e.trashed,
            audience: { kind: e.audience.kind, readers: ids(e.audience) },
            change: e.change === null ? null : { at: e.at!.toISOString(), hidden: e.change.hidden, via: e.change.via },
            cover: e.cover,
          })),
          `the list of ${who === "party" ? "the party" : `account ${who}`}`,
        );
      }
      // Anyone who is not a Player now has no list.
      for (const [i, role] of roles.entries()) {
        if (role === "player") continue;
        assert.equal(await withScope(app, dm, (tx) => projectWhoKnows(tx, campaign, accounts[i]!)), "not_a_player");
      }
    }),
    { seed, numRuns: runs ?? 60 },
  );
});
