import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, SMALL_IMAGE_BYTES, testPool } from "../itesting.ts";

/**
 * Random campaigns, members of each role, pages of every audience in and
 * out of the trash, and images of both budgets with random uses, through
 * role changes, removals, freed seats, purges, rejoins by invite, account
 * deletions, shares and trash moves, read and written as the app's role,
 * with and without a preview, and compared with a model of I and the
 * write policies (docs/design/m4b-images.md, sections 1, 2, 5.9 and 6, and
 * section 12's Image access row). Images and uses are seeded as the
 * owner. Grown to covers (docs/design/m4b-covers.md, sections 1 and 2, and
 * section 12's Image access row): random covers, at most one a page, each
 * of an image of its page's own budget, set, moved and removed by the
 * owner between checks, are uses of part `cover` that I, the reads and the
 * write policies take as they take a body's. Its invariants:
 *
 * - **I:** a scope reads an image only in its own campaign: as a DM every image of the DMs' budget, as its owner an image of their own budget while a member of any role, and an image any page it reads under R uses, in its body or as its cover. A preview reads as the Player or the party a DM of the scope's campaign names, never the DMs' budget or anyone's own.
 * - **A use** reads under its page's R, a cover with its point and description, and a budget's row only by its writers, as `page_bytes` is read.
 * - **Writes:** an image goes in only as its budget's writer in an open campaign, the DMs' for a DM and one's own for a DM or Player who owns an only-me page there. A use or a cover goes in only on a page its writer writes, of an image of that page's own budget, a second cover on a page meets the unique index, both go out only from such a page, and no one updates either.
 * - **The definers** answer as the policies: `hoard_image_in_budget()` true exactly where a use's insert passes the policy, and `hoard_lock_images()` locking the images of budgets the actor writes.
 * - **Departures:** a member who leaves or is removed keeps their images while their departure lasts, a purge after a freed seat deletes them with the departure's last page, a rejoin after a freed seat deletes them, and an account's deletion deletes them.
 * - **Counts:** after every step each budget's row holds the sum of its images' counted bytes, each image's `uses` its rows of both parts with `unused_since` set exactly when there are none, no use or cover joins two budgets, no page holds two covers, and the stored images, uses and covers are the model's.
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const ROLES = ["dm", "player", "viewer"] as const;
type Role = (typeof ROLES)[number];
type Audience = "dms" | "party" | "chosen" | "author";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url });
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
type Shape<A> = A extends fc.Arbitrary<infer T> ? T : never;
const sorted = (ids: string[]) => [...ids].sort();

type Page = { id: string; owner: number | null; audience: Audience; readers: number[]; trashed: boolean };
type Image = { id: string; owner: number | null; uses: Set<string> };
/** A page's cover: its image, its point in ten-thousandths and its description (docs/design/m4b-covers.md, section 1). */
type Cover = { image: string; x: number; y: number; description: string };
type Departure = { freed: boolean };
type Model = { id: string; link: Buffer; roles: Array<Role | null>; archived: boolean; pages: Page[]; images: Image[]; covers: Map<string, Cover>; departures: Map<number, Departure> };
type World = { accounts: string[]; deleted: Set<number>; models: Model[] };
type Preview = number | "party" | null;

/** A page: a DM page of an audience, whose chosen readers are picked from the campaign's Players, or an only-me page of any account by place. */
const pageShape = fc.record({
  audience: fc.constantFrom<Audience>("dms", "party", "chosen", "author"),
  owner: fc.nat({ max: ACCOUNTS - 1 }),
  readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
  trashed: fc.boolean(),
});
/** An image: the DMs' or an account's own budget by place, and the pages of its budget that use it, by place among them. */
const imageShape = fc.record({ owner: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }), uses: fc.array(fc.nat(), { maxLength: 3 }) });
/** Descriptions a cover holds: decorative, plain and with bytes past its code points. */
const DESCRIPTIONS = ["", "Mira at the docks", "Saltmère 🗝"];
/** A cover: a page by place, an image of the page's own budget by place among them, a point and a description. */
const coverShape = fc.record({ page: fc.nat(), image: fc.nat(), x: fc.nat({ max: 10_000 }), y: fc.nat({ max: 10_000 }), description: fc.constantFrom(...DESCRIPTIONS) });
const campaignShape = fc
  .record({
    roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
    firstDm: fc.nat({ max: ACCOUNTS - 1 }),
    archived: fc.boolean(),
    pages: fc.array(pageShape, { maxLength: 6 }),
    images: fc.array(imageShape, { maxLength: 5 }),
    covers: fc.array(coverShape, { maxLength: 3 }),
  })
  .map((shape) => {
    shape.roles[shape.firstDm] = "dm";
    return shape;
  });

/** A preview a transaction sets: none, more often than not, the party, or an account by place. */
const previewShape = fc.oneof({ arbitrary: fc.constant(null), weight: 3 }, { arbitrary: fc.constant("party" as const), weight: 1 }, { arbitrary: fc.nat({ max: ACCOUNTS - 1 }), weight: 2 });

/** A step: a change of the world, or, four times as often as any one change, a check from one scope. */
const stepShape = fc.oneof(
  fc.record({ kind: fc.constant("role" as const), campaign: fc.nat(), account: fc.nat({ max: ACCOUNTS - 1 }), role: fc.option(fc.constantFrom(...ROLES), { nil: null }) }),
  fc.record({ kind: fc.constant("free" as const), campaign: fc.nat(), account: fc.nat({ max: ACCOUNTS - 1 }) }),
  fc.record({ kind: fc.constant("purge" as const), campaign: fc.nat() }),
  fc.record({ kind: fc.constant("rejoin" as const), campaign: fc.nat(), account: fc.nat({ max: ACCOUNTS - 1 }) }),
  fc.record({ kind: fc.constant("deleteAccount" as const), account: fc.nat({ max: ACCOUNTS - 1 }) }),
  fc.record({ kind: fc.constant("share" as const), campaign: fc.nat(), page: fc.nat(), audience: fc.constantFrom<Audience>("dms", "party", "chosen"), readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }) }),
  fc.record({ kind: fc.constant("trash" as const), campaign: fc.nat(), page: fc.nat() }),
  fc.record({ kind: fc.constant("archive" as const), campaign: fc.nat() }),
  fc.record({ kind: fc.constant("image" as const), campaign: fc.nat(), owner: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }) }),
  fc.record({ kind: fc.constant("use" as const), campaign: fc.nat(), image: fc.nat(), page: fc.nat(), drop: fc.boolean() }),
  fc.record({ kind: fc.constant("cover" as const), campaign: fc.nat(), drop: fc.boolean(), cover: coverShape }),
  { arbitrary: fc.record({ kind: fc.constant("check" as const), actor: fc.nat({ max: ACCOUNTS - 1 }), campaign: fc.nat(), preview: previewShape, page: fc.nat(), image: fc.nat() }), weight: 4 },
);

type Step = Shape<typeof stepShape>;
type CampaignShape = Shape<typeof campaignShape>;

const NO_READERS = [false, false, false, false, false];

/**
 * A Player with an image on her own page and one in her budget no page uses, removed, then checked by herself, by the DM
 * and in the DM's preview of her, freed, purged and checked again, and a Viewer who played before and owns an image.
 */
const DEPARTED_EXAMPLE: [CampaignShape[], Step[]] = [
  [
    {
      roles: ["dm", "player", "viewer", null, null],
      firstDm: 0,
      archived: false,
      pages: [
        { audience: "author", owner: 1, readers: NO_READERS, trashed: false },
        { audience: "party", owner: 0, readers: NO_READERS, trashed: false },
        { audience: "author", owner: 2, readers: NO_READERS, trashed: true },
      ],
      images: [
        { owner: 1, uses: [0] },
        { owner: 1, uses: [] },
        { owner: null, uses: [0] },
        { owner: 2, uses: [0] },
      ],
      // The Player's unused image as her page's cover, and the DMs' image as the party page's, so the departure and the
      // purge take a cover with its page and her images, and the party page's stays.
      covers: [
        { page: 0, image: 1, x: 2500, y: 7500, description: "Mira at the docks" },
        { page: 1, image: 0, x: 0, y: 10_000, description: "Saltmère 🗝" },
      ],
    },
  ],
  [
    { kind: "check", actor: 1, campaign: 0, preview: null, page: 0, image: 0 },
    { kind: "check", actor: 2, campaign: 0, preview: null, page: 2, image: 3 },
    { kind: "role", campaign: 0, account: 1, role: null },
    { kind: "check", actor: 1, campaign: 0, preview: null, page: 0, image: 0 },
    { kind: "check", actor: 0, campaign: 0, preview: 1, page: 0, image: 0 },
    { kind: "purge", campaign: 0 },
    { kind: "free", campaign: 0, account: 1 },
    { kind: "check", actor: 1, campaign: 0, preview: null, page: 0, image: 1 },
    { kind: "purge", campaign: 0 },
    { kind: "check", actor: 0, campaign: 0, preview: null, page: 1, image: 2 },
    { kind: "rejoin", campaign: 0, account: 1 },
    { kind: "check", actor: 1, campaign: 0, preview: null, page: 0, image: 0 },
  ],
];

/** How often the checks met each cover case, so a run that never reached one fails rather than passing on nothing. */
const reached = { coverRead: 0, coverHidden: 0, coverMade: 0, coverRefused: 0, secondCover: 0 };

const players = (roles: Array<Role | null>, picks: boolean[]) => picks.flatMap((on, i) => (on && roles[i] === "player" ? [i] : []));

/** The viewer the policies read for: the actor with no preview, or a DM's Player or party, else no one (m4-audiences.md, D-261206-13). */
function viewerOf(m: Model, actor: number, preview: Preview): { role: Role | null; id: number | null } {
  const role = m.roles[actor] ?? null;
  if (preview === null) return { role, id: actor };
  if (role !== "dm") return { role: null, id: null };
  if (preview === "party") return { role: "viewer", id: null };
  if (m.roles[preview] === "player") return { role: "player", id: preview };
  return { role: null, id: null };
}

/** The covers of a campaign's pages, each with its page's ID, in one string a stored row also gives. */
const coverLine = (pageId: string, c: Cover) => `${pageId} ${c.image} ${c.x} ${c.y} ${c.description}`;

/** R, milestone 4's read of a page. */
function readable(m: Model, actor: number, p: Page, preview: Preview): boolean {
  const v = viewerOf(m, actor, preview);
  if (p.owner === actor && preview === null && m.roles[actor] !== null) return true;
  if (p.audience !== "author" && v.role === "dm") return true;
  if (p.trashed) return false;
  return (p.audience === "party" && (v.role === "player" || v.role === "viewer")) || (p.audience === "chosen" && v.role === "player" && v.id !== null && p.readers.includes(v.id));
}

/** I (section 2): the budget's writers as O reads them, or a page R admits that uses the image, in its body or as its cover. */
function readsImage(m: Model, actor: number, image: Image, preview: Preview): boolean {
  if (image.owner === null && viewerOf(m, actor, preview).role === "dm") return true;
  if (image.owner === actor && preview === null && m.roles[actor] !== null) return true;
  return m.pages.some((p) => (image.uses.has(p.id) || m.covers.get(p.id)?.image === image.id) && readable(m, actor, p, preview));
}

/** Whether the actor may write: a DM or Player of an open campaign (`hoard_can_write()`). */
function canWrite(m: Model, actor: number): boolean {
  const role = m.roles[actor];
  return !m.archived && (role === "dm" || role === "player");
}

/** W's writers of a page, and so of its budget: a DM for a page with no owner, its owner for an only-me page. */
function writesBudget(m: Model, actor: number, budgetOwner: number | null): boolean {
  return canWrite(m, actor) && (budgetOwner === null ? m.roles[actor] === "dm" : budgetOwner === actor);
}

/** What a cleanup's calls of hoard_clean_readers() do when an account stops being a Player: out of every list, an emptied `chosen` back to `dms`. */
function forget(m: Model, account: number): void {
  for (const p of m.pages) {
    if (!p.readers.includes(account)) continue;
    p.readers = p.readers.filter((r) => r !== account);
    if (p.audience === "chosen" && p.readers.length === 0) p.audience = "dms";
  }
}

/** Takes pages out of the model, with every use and cover of them. */
function dropPages(m: Model, gone: (p: Page) => boolean): void {
  const ids = new Set(m.pages.filter(gone).map((p) => p.id));
  m.pages = m.pages.filter((p) => !ids.has(p.id));
  for (const image of m.images) for (const id of ids) image.uses.delete(id);
  for (const id of ids) m.covers.delete(id);
}

/** Takes images out of the model, with every cover of them, as their rows' cascade takes their uses. */
function keepImages(m: Model, kept: (image: Image) => boolean): void {
  m.images = m.images.filter(kept);
  const ids = new Set(m.images.map((i) => i.id));
  for (const [page, c] of m.covers) if (!ids.has(c.image)) m.covers.delete(page);
}

/** A cover's row, as the owner, as the cover route would leave it. */
async function insertCover(m: Model, pageId: string, c: Cover): Promise<void> {
  await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, $4, $5, $6)", [m.id, pageId, c.image, c.x, c.y, c.description]);
  m.covers.set(pageId, c);
}

/** A cover shape's page and image, the image of the page's own budget, or null when there is none to pick. */
function pickCover(m: Model, shape: Shape<typeof coverShape>): { page: Page; cover: Cover } | null {
  const page = m.pages[shape.page % Math.max(1, m.pages.length)];
  if (!page) return null;
  const budget = m.images.filter((i) => i.owner === page.owner);
  const image = budget[shape.image % Math.max(1, budget.length)];
  if (!image) return null;
  return { page, cover: { image: image.id, x: shape.x, y: shape.y, description: shape.description } };
}

/** Seeds the campaigns as the owner, each with a Player invite by link for the rejoins, and the model of each. */
async function seedWorld(world: World, shape: Array<Shape<typeof campaignShape>>): Promise<void> {
  for (const c of shape) {
    const id = randomUUID();
    const dm = world.accounts[c.firstDm]!;
    await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Campaign', $2, $3)", [id, dm, c.archived ? new Date() : null]);
    for (const [i, role] of c.roles.entries()) if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, world.accounts[i], role]);
    const link = randomBytes(32);
    await owner.query("insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'player', $4, 50, now() + interval '7 days')", [randomUUID(), id, dm, sha256(link)]);
    const m: Model = { id, link, roles: [...c.roles], archived: c.archived, pages: [], images: [], covers: new Map(), departures: new Map() };
    for (const page of c.pages) {
      const readers = players(c.roles, page.readers);
      const audience: Audience = page.audience === "chosen" && readers.length === 0 ? "dms" : page.audience;
      const ownerOf = audience === "author" ? page.owner : null;
      const pageId = await insertPage(owner, {
        campaign: id,
        owner: ownerOf === null ? undefined : world.accounts[ownerOf],
        createdBy: ownerOf === null ? dm : undefined,
        audience: audience === "author" ? undefined : audience,
        readers: audience === "chosen" ? readers.map((r) => world.accounts[r]!) : undefined,
        trashedAt: page.trashed ? new Date() : null,
      });
      m.pages.push({ id: pageId, owner: ownerOf, audience, readers: audience === "chosen" ? readers : [], trashed: page.trashed });
    }
    for (const image of c.images) {
      const made = await addImageAsOwner(world, m, image.owner);
      // Its uses are pages of its own budget only, as the policy keeps them (D-261208-110).
      const budgetPages = m.pages.filter((p) => p.owner === image.owner);
      for (const n of image.uses) {
        const p = budgetPages[n % Math.max(1, budgetPages.length)];
        if (p && !made.uses.has(p.id)) {
          await insertUse(owner, id, p.id, made.id);
          made.uses.add(p.id);
        }
      }
    }
    for (const shape of c.covers) {
      const picked = pickCover(m, shape);
      if (picked && !m.covers.has(picked.page.id)) await insertCover(m, picked.page.id, picked.cover);
    }
    world.models.push(m);
  }
}

async function addImageAsOwner(world: World, m: Model, budgetOwner: number | null): Promise<Image> {
  const id = await insertImage(owner, { campaign: m.id, owner: budgetOwner === null ? undefined : world.accounts[budgetOwner], createdBy: world.accounts[m.roles.indexOf("dm")] ?? null });
  const image: Image = { id, owner: budgetOwner, uses: new Set() };
  m.images.push(image);
  return image;
}

/** Changes a role as the owner, a removal recording a departure through its trigger, and the model with the triggers' work. */
async function setRole(m: Model, world: World, account: number, role: Role | null): Promise<void> {
  const id = world.accounts[account];
  if (role === null) {
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [m.id, id]);
    m.departures.set(account, { freed: false });
  } else {
    await owner.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = $2", [m.id, id, role]);
  }
  if (m.roles[account] === "player" && role !== "player") forget(m, account);
  m.roles[account] = role;
}

/** The purge of one campaign (m3-pages.md, section 5.11, grown by section 5.9): freed departures' only-me pages, those departures, then their owners' images. */
function purgeModel(m: Model): void {
  const member = (a: number) => m.roles[a] !== null;
  dropPages(m, (p) => p.owner !== null && !member(p.owner) && m.departures.get(p.owner)?.freed === true);
  for (const [a, d] of m.departures) if (d.freed && !m.pages.some((p) => p.owner === a)) m.departures.delete(a);
  keepImages(m, (image) => image.owner === null || member(image.owner) || m.departures.has(image.owner));
}

test("every scope reads exactly the images, uses and budgets I and the read policies admit, previews included, writes only what the write policies admit, and every count holds after each step", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(campaignShape, { minLength: 1, maxLength: 2 }), fc.array(stepShape, { minLength: 1, maxLength: 14 }), async (shapes, steps) => {
      await owner.query("delete from campaigns");
      const accounts: string[] = [];
      for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner));
      const world: World = { accounts, deleted: new Set(), models: [] };
      await seedWorld(world, shapes);
      await counts(world, "the seed");

      for (const step of steps) {
        if (step.kind === "deleteAccount") {
          if (world.deleted.has(step.account)) continue;
          // An account that is a campaign's only DM is refused deletion, so it is not a step a route can take.
          if (world.models.some((m) => m.roles[step.account] === "dm" && m.roles.filter((r) => r === "dm").length === 1)) continue;
          await owner.query("delete from users where id = $1", [accounts[step.account]]);
          world.deleted.add(step.account);
          for (const m of world.models) {
            if (m.roles[step.account] === "player") forget(m, step.account);
            m.roles[step.account] = null;
            m.departures.delete(step.account);
            dropPages(m, (p) => p.owner === step.account);
            keepImages(m, (image) => image.owner !== step.account);
          }
        } else if (step.kind === "check") {
          if (world.deleted.has(step.actor)) continue;
          await check(world, world.models[step.campaign % world.models.length]!, step);
        } else {
          const m = world.models[step.campaign % world.models.length]!;
          if (step.kind === "role") {
            if (world.deleted.has(step.account) || m.roles[step.account] === null) continue;
            const next = [...m.roles];
            next[step.account] = step.role;
            if (!next.includes("dm")) continue;
            await setRole(m, world, step.account, step.role);
          } else if (step.kind === "free") {
            const d = m.departures.get(step.account);
            if (!d || d.freed) continue;
            await owner.query("update page_owner_departures set freed_at = now() where campaign_id = $1 and account_id = $2", [m.id, accounts[step.account]]);
            d.freed = true;
          } else if (step.kind === "purge") {
            await withTx(app, (tx) => tx.query("select * from hoard_purge_campaign($1)", [m.id]));
            purgeModel(m);
          } else if (step.kind === "rejoin") {
            if (world.deleted.has(step.account) || m.roles[step.account] !== null || m.archived) continue;
            const joined = await withScope(app, { account: accounts[step.account]! }, async (tx) => (await tx.query("select * from hoard_redeem_invite($1, false, $2, 50)", [sha256(m.link), m.id])).rows);
            assert.equal(joined.length, 1, `account ${step.account} rejoins`);
            if (m.departures.get(step.account)?.freed) {
              dropPages(m, (p) => p.owner === step.account);
              keepImages(m, (image) => image.owner !== step.account);
            }
            m.departures.delete(step.account);
            m.roles[step.account] = "player";
          } else if (step.kind === "share") {
            const dmPages = m.pages.filter((p) => p.owner === null);
            const p = dmPages[step.page % Math.max(1, dmPages.length)];
            if (!p) continue;
            const readers = step.audience === "chosen" ? players(m.roles, step.readers) : [];
            if (step.audience === "chosen" && readers.length === 0) continue;
            await owner.query("update pages set audience = $2, readers = $3 where id = $1", [p.id, step.audience, readers.map((r) => accounts[r]!).sort()]);
            Object.assign(p, { audience: step.audience, readers });
          } else if (step.kind === "trash") {
            const p = m.pages[step.page % Math.max(1, m.pages.length)];
            if (!p) continue;
            p.trashed = !p.trashed;
            await owner.query("update pages set trashed_at = $2 where id = $1", [p.id, p.trashed ? new Date() : null]);
          } else if (step.kind === "archive") {
            m.archived = !m.archived;
            await owner.query("update campaigns set archived_at = $2 where id = $1", [m.id, m.archived ? new Date() : null]);
          } else if (step.kind === "cover") {
            // Set, moved, described or removed by the owner, as the cover route's delete and insert leave it.
            const picked = pickCover(m, step.cover);
            if (!picked) continue;
            const had = m.covers.has(picked.page.id);
            if (step.drop && !had) continue;
            if (had) {
              await owner.query("delete from asset_uses where page_id = $1 and part = 'cover'", [picked.page.id]);
              m.covers.delete(picked.page.id);
            }
            if (!step.drop) await insertCover(m, picked.page.id, picked.cover);
          } else if (step.kind === "image") {
            if (step.owner !== null && (world.deleted.has(step.owner) || m.roles[step.owner] === null)) continue;
            await addImageAsOwner(world, m, step.owner);
          } else {
            const image = m.images[step.image % Math.max(1, m.images.length)];
            if (!image) continue;
            const budgetPages = m.pages.filter((p) => p.owner === image.owner);
            const p = budgetPages[step.page % Math.max(1, budgetPages.length)];
            if (!p) continue;
            if (step.drop) {
              if (!image.uses.has(p.id)) continue;
              await owner.query("delete from asset_uses where page_id = $1 and part = 'body' and asset_id = $2", [p.id, image.id]);
              image.uses.delete(p.id);
            } else {
              if (image.uses.has(p.id)) continue;
              await insertUse(owner, m.id, p.id, image.id);
              image.uses.add(p.id);
            }
          }
        }
        await counts(world, JSON.stringify(step));
      }
    }),
    { seed, numRuns: runs ?? 60, examples: [DEPARTED_EXAMPLE] },
  );
  for (const [kind, n] of Object.entries(reached)) assert.ok(n > 0, `no check reached ${kind}`);
});

/** The stored images, uses and budgets are the model's, every count holds, and no use joins two budgets. */
async function counts(world: World, label: string): Promise<void> {
  for (const m of world.models) {
    const images = await owner.query<{ id: string; owner_id: string | null; uses: number; unused: boolean; rows: number }>(
      `select a.id, a.owner_id, a.uses, a.unused_since is not null as unused, (select count(*)::int from asset_uses u where u.asset_id = a.id) as rows
         from assets a where a.campaign_id = $1 order by a.id`,
      [m.id],
    );
    assert.deepEqual(images.rows.map((r) => r.id), sorted(m.images.map((i) => i.id)), `the images of ${m.id} after ${label}`);
    for (const r of images.rows) {
      const image = m.images.find((i) => i.id === r.id)!;
      assert.equal(r.owner_id, image.owner === null ? null : world.accounts[image.owner], `budget of ${r.id} after ${label}`);
      assert.equal(r.uses, r.rows, `uses of ${r.id} after ${label}`);
      assert.equal(r.unused, r.uses === 0, `unused_since of ${r.id} after ${label}`);
    }
    const uses = await owner.query<{ page_id: string; asset_id: string }>("select page_id, asset_id from asset_uses where campaign_id = $1 and part = 'body' order by 1, 2", [m.id]);
    assert.deepEqual(
      uses.rows.map((r) => `${r.page_id} ${r.asset_id}`),
      m.images.flatMap((i) => [...i.uses].map((p) => `${p} ${i.id}`)).sort(),
      `the uses of ${m.id} after ${label}`,
    );
    const covers = await owner.query<{ line: string }>(
      "select page_id || ' ' || asset_id || ' ' || focus_x || ' ' || focus_y || ' ' || description as line from asset_uses where campaign_id = $1 and part = 'cover' order by 1",
      [m.id],
    );
    assert.deepEqual(covers.rows.map((r) => r.line), [...m.covers].map(([p, c]) => coverLine(p, c)).sort(), `the covers of ${m.id} after ${label}`);
    const twice = await owner.query("select page_id from asset_uses where campaign_id = $1 and part = 'cover' group by page_id having count(*) > 1", [m.id]);
    assert.equal(twice.rowCount, 0, `a page holds two covers after ${label}`);
    const across = await owner.query("select 1 from asset_uses u join pages p on p.id = u.page_id join assets a on a.id = u.asset_id where u.campaign_id = $1 and p.owner_id is distinct from a.owner_id", [m.id]);
    assert.equal(across.rowCount, 0, `a use or a cover joins two budgets after ${label}`);
    const budgets = await owner.query<{ owner_id: string | null; bytes: string; summed: string }>(
      `select b.owner_id, b.bytes, coalesce((select sum(a.bytes) from assets a where a.campaign_id = b.campaign_id and a.owner_id is not distinct from b.owner_id), 0) as summed
         from image_bytes b where b.campaign_id = $1`,
      [m.id],
    );
    for (const b of budgets.rows) assert.equal(b.bytes, b.summed, `the budget of ${b.owner_id ?? "the DMs"} after ${label}`);
    const owners = new Set(m.images.map((i) => i.owner));
    for (const o of owners) assert.ok(budgets.rows.some((b) => b.owner_id === (o === null ? null : world.accounts[o])), `a budget row for every budget with images after ${label}`);
  }
}

/** One check from one scope: what it reads, then, with no preview, what it may write, rolled back. */
async function check(world: World, m: Model, step: { actor: number; preview: Preview; page: number; image: number }): Promise<void> {
  const accounts = world.accounts;
  const actor = step.actor;
  const preview = step.preview !== null && typeof step.preview === "number" && world.deleted.has(step.preview) ? null : step.preview;
  const label = JSON.stringify({ step, roles: m.roles, archived: m.archived, departures: [...m.departures] });
  const ownerRows = (await owner.query<{ owner_id: string | null }>("select owner_id from image_bytes where campaign_id = $1", [m.id])).rows;
  const role = m.roles[actor] ?? null;
  const wantBudgets = ownerRows
    .filter((r) => (r.owner_id === null ? role === "dm" : r.owner_id === accounts[actor] && role !== null))
    .map((r) => r.owner_id ?? "dms")
    .sort();
  const wantImages = sorted(m.images.filter((i) => readsImage(m, actor, i, preview)).map((i) => i.id));
  const reads = (pid: string) => readable(m, actor, m.pages.find((p) => p.id === pid)!, preview);
  const wantUses = [
    ...m.images.flatMap((i) => [...i.uses].filter(reads).map((pid) => `${pid} body ${i.id}`)),
    ...[...m.covers].filter(([pid]) => reads(pid)).map(([pid, c]) => `${pid} cover ${c.image}`),
  ].sort();
  const wantCovers = [...m.covers].filter(([pid]) => reads(pid)).map(([pid, c]) => coverLine(pid, c)).sort();
  if (wantCovers.length > 0) reached.coverRead++;
  if (wantCovers.length < m.covers.size) reached.coverHidden++;

  const rollback = new Error("roll back");
  await withScope(app, { account: accounts[actor]!, campaign: m.id }, async (tx) => {
    if (preview !== null) await tx.query("select set_config('hoard.preview', $1, true)", [preview === "party" ? "party" : accounts[preview]]);
    assert.deepEqual(sorted((await tx.query<{ id: string }>("select id from assets")).rows.map((r) => r.id)), wantImages, `images read ${label}`);
    assert.deepEqual((await tx.query<{ u: string }>("select page_id || ' ' || part || ' ' || asset_id as u from asset_uses")).rows.map((r) => r.u).sort(), wantUses, `uses read ${label}`);
    const covers = await tx.query<{ line: string }>("select page_id || ' ' || asset_id || ' ' || focus_x || ' ' || focus_y || ' ' || description as line from asset_uses where part = 'cover'");
    assert.deepEqual(covers.rows.map((r) => r.line).sort(), wantCovers, `covers read with their points and descriptions ${label}`);
    assert.deepEqual((await tx.query<{ o: string }>("select coalesce(owner_id::text, 'dms') as o from image_bytes")).rows.map((r) => r.o).sort(), wantBudgets, `budgets read ${label}`);
    // A preview's writes are its read-only transaction's to refuse, so writes are checked without one, the definers' guard aside.
    const lockable = m.images.filter((i) => preview === null && writesBudget(m, actor, i.owner)).length;
    assert.equal((await tx.query<{ n: number }>("select hoard_lock_images($1::uuid[]) as n", [m.images.map((i) => i.id)])).rows[0]!.n, lockable, `images locked ${label}`);
    if (preview !== null) throw rollback;

    const attempt = async (sql: string, values: unknown[]) => {
      await tx.query("savepoint w");
      try {
        return (await tx.query(sql, values)).rowCount;
      } catch (err) {
        return refusalOf(err) ?? (err as { code?: string }).code ?? String(err);
      } finally {
        await tx.query("rollback to savepoint w");
      }
    };
    const makeImage = (budgetOwner: string | null) =>
      attempt("insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by) values ($1, $2, $3, $4, 1, 1, 1, false, false, $5, $6)", [
        m.id,
        randomUUID(),
        budgetOwner,
        randomBytes(32),
        SMALL_IMAGE_BYTES,
        accounts[actor],
      ]);
    const ownsOne = m.pages.some((p) => p.owner === actor);
    assert.equal(await makeImage(null), canWrite(m, actor) && role === "dm" ? 1 : "refused", `a DMs' image made ${label}`);
    assert.equal(await makeImage(accounts[actor]!), canWrite(m, actor) && ownsOne ? 1 : "refused", `an own image made ${label}`);

    // A use of any image on any page, its own budget's or another's, and the definer's word on it.
    const page = m.pages[step.page % Math.max(1, m.pages.length)];
    const image = m.images[step.image % Math.max(1, m.images.length)];
    if (page && image) {
      const allowed = writesBudget(m, actor, page.owner) && image.owner === page.owner;
      const inBudget = (await tx.query<{ yes: boolean }>("select hoard_image_in_budget($1, $2) as yes", [image.id, page.owner === null ? null : accounts[page.owner]])).rows[0]!.yes;
      assert.equal(inBudget, writesBudget(m, actor, page.owner) && image.owner === page.owner, `hoard_image_in_budget ${label}`);
      const want = !allowed ? "refused" : image.uses.has(page.id) ? "23505" : 1;
      assert.equal(await attempt("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [m.id, page.id, image.id]), want, `a use made ${label}`);
      // The same image as the page's cover: the same policy, and the unique index for a page that holds one.
      const wantCover = !allowed ? "refused" : m.covers.has(page.id) ? "23505" : 1;
      reached[wantCover === "refused" ? "coverRefused" : wantCover === 1 ? "coverMade" : "secondCover"]++;
      assert.equal(
        await attempt("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 5000, 5000, '')", [m.id, page.id, image.id]),
        wantCover,
        `a cover made ${label}`,
      );
    }
    // No one updates a use or a cover, so a move replaces the row (docs/design/m4b-covers.md, section 2).
    assert.equal(await attempt("update asset_uses set focus_x = 0", []), "no privilege", `a cover moved in place ${label}`);
    const written =
      m.images.reduce((n, i) => n + [...i.uses].filter((pid) => writesBudget(m, actor, m.pages.find((p) => p.id === pid)!.owner)).length, 0) +
      [...m.covers.keys()].filter((pid) => writesBudget(m, actor, m.pages.find((p) => p.id === pid)!.owner)).length;
    assert.equal(await attempt("delete from asset_uses", []), written, `uses and covers deleted ${label}`);
    throw rollback;
  }).catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
}
