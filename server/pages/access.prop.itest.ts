import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertSecret, insertTrueValue, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";

/**
 * Random campaigns, members of each role, pages of every audience, in the
 * trash or not, with a field and a link each, role changes, removals,
 * rejoins, hand-overs, shares, trash moves and archives, read and written
 * as the app's role, with and without a preview, and compared with a model
 * of R, O and W (docs/design/m3-pages.md, section 12, Page access, grown by
 * docs/design/m4-audiences.md, sections 1 and 2 and section 12's Page
 * access row), and by milestone 4c's secrets and real names with their
 * reader lists, a link and an image inside each secret, and a real name's
 * true cover (section 12's Page access row as 4c's commit 1 grows it, and
 * the hooks of docs/design/m4b-images.md and docs/design/m4b-covers.md,
 * section 11). Its invariants:
 *
 * - **R:** a scope reads a page only in its own campaign: as a DM any page but an only-me one, as its owner an only-me page while a member of any role, and outside the trash, as a Player or Viewer a `party` page and as a Player a `chosen` page that lists them.
 * - **A preview** reads as the Player or the party a DM of the scope's campaign names, never the DM's own only-me pages, and as no one for anyone else or anything else.
 * - **A link row** reads under R of its source, and for a reader who is not O of the source only when its target is null or readable (D-261206-7).
 * - **W:** a scope changes and deletes a page only in its own open campaign, as a DM or Player, a page with no owner only as a DM and an only-me page only as its owner. So a Viewer, an archived campaign's members, and a Player who reads a shared page write none of it.
 * - **Making a page:** a DM makes `dms` pages, and an only-me page of their own only while they own one there, and a Player their own `author` pages, each in the scope's open campaign and as themselves (D-261206-45).
 * - **The column privileges and checks** let a writer change a page's audience and readers, refuse a DM's page made only me and a Player's widened, and refuse a change to a page's owner or campaign, and to a link's target, in any scope.
 * - **Reader lists** hold only current Players after every step, a Player who leaves, is removed or changes role leaving every list, an emptied `chosen` falling back to `dms`, and a rejoin starting in none (D-261206-3), but for a cleanup cut off between batches (D-261223-44): the lists it has not reached still name its account, which is no Player there and reads nothing through them, nobody becomes a Player there until it ends, and once every cleanup has ended every list holds only current Players.
 * - **The role read is live:** each statement reads the role and archive the last change left.
 * - **A secret or a real name** reads under its page's R and then its own audience read as R reads a page's, and so do a link and an image's use inside a secret and a real name's true cover. A true cover with no real name beside it reads to a DM with no preview alone. An image reads to a DM of its budget with no preview, and otherwise through a use the viewer reads.
 * - **Only a DM who writes a page** writes its secrets and real names and deletes its true covers, and makes a secret only on a DM page, and no one puts a true cover on a page with an owner, its owner included.
 * - **Every secret's and real name's reader list** holds only current Players after every step, as a page's does, an emptied `chosen` falling back to `dms`, and a cleanup cut off between batches leaves its account in them as in a page's.
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const ROLES = ["dm", "player", "viewer"] as const;
type Role = (typeof ROLES)[number];
type Audience = "dms" | "party" | "chosen" | "author";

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
  for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner));
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** An item's audience among the three a secret or a real name takes, with its chosen readers picked from the campaign's Players. */
const itemShape = fc.record({
  audience: fc.constantFrom<ItemAudience>("dms", "party", "chosen"),
  readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
});

/**
 * A page: a DM page of an audience, whose chosen readers are picked from the campaign's Players, or an only-me page with its owner by place, who
 * may be any account, a non-member or one whose role has changed since. A DM page holds secrets, each with a link to a page of the campaign or to
 * none and an image, and may hold a real name with its true cover, or with `loneCover` a true cover with no real name beside it.
 */
const pageShape = fc.record({
  audience: fc.constantFrom<Audience>("dms", "party", "chosen", "author"),
  owner: fc.nat({ max: ACCOUNTS - 1 }),
  readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
  trashed: fc.boolean(),
  target: fc.option(fc.nat(), { nil: null }),
  secrets: fc.array(fc.record({ item: itemShape, target: fc.option(fc.nat(), { nil: null }) }), { maxLength: 2 }),
  realName: fc.option(itemShape, { nil: null }),
  loneCover: fc.boolean(),
});

/** One campaign: each account's role or none, a DM always, whether it is archived, and its pages, each linking one of them or none. */
const campaignShape = fc
  .record({
    roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
    firstDm: fc.nat({ max: ACCOUNTS - 1 }),
    archived: fc.boolean(),
    pages: fc.array(pageShape, { maxLength: 7 }),
  })
  .map((shape) => {
    shape.roles[shape.firstDm] = "dm";
    return shape;
  });

/**
 * Where a leave's cleanup is cut off: which of the lists that name the account it has not reached yet, by place
 * among them, and whether its row stays open when it reached them all, as between the last list and the row's delete.
 */
const cutShape = fc.record({ unreached: fc.array(fc.boolean(), { maxLength: 8 }), open: fc.boolean() });
type Cut = { unreached: boolean[]; open: boolean };

/** A preview a transaction sets: none, the party, an account by place, or text that is neither. */
const previewShape = fc.oneof(fc.constant(null), fc.constant("party" as const), fc.nat({ max: ACCOUNTS - 1 }), fc.constantFrom("Party", "nobody", "00000000-0000-4000-8000-000000000000"));

/** A step: a role change, removal or rejoin, a hand-over, a share, a trash move, an archive or reopening, or a check from one scope, its campaign by place, none or one that does not exist. */
const stepShape = fc.oneof(
  fc.record({ kind: fc.constant("role" as const), campaign: fc.nat(), account: fc.nat({ max: ACCOUNTS - 1 }), role: fc.option(fc.constantFrom(...ROLES), { nil: null }), cut: cutShape }),
  fc.record({ kind: fc.constant("handover" as const), campaign: fc.nat(), from: fc.nat({ max: ACCOUNTS - 1 }), to: fc.nat({ max: ACCOUNTS - 1 }), cut: cutShape }),
  fc.record({ kind: fc.constant("clean" as const), campaign: fc.nat(), cleanup: fc.nat() }),
  fc.record({ kind: fc.constant("share" as const), campaign: fc.nat(), page: fc.nat(), audience: fc.constantFrom<Audience>("dms", "party", "chosen"), readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }) }),
  fc.record({ kind: fc.constant("trash" as const), campaign: fc.nat(), page: fc.nat() }),
  fc.record({ kind: fc.constant("reveal" as const), campaign: fc.nat(), item: fc.nat(), to: itemShape }),
  fc.record({ kind: fc.constant("archive" as const), campaign: fc.nat() }),
  fc.record({ kind: fc.constant("check" as const), actor: fc.nat({ max: ACCOUNTS - 1 }), campaign: fc.oneof(fc.nat(), fc.constant("none" as const), fc.constant("stranger" as const)), preview: previewShape }),
);

type ItemAudience = "dms" | "party" | "chosen";
/** A secret or a real name: its row's ID, audience and readers, and the image its use or true cover shows. */
type Item = { id: string; table: "page_secrets" | "page_true_values"; audience: ItemAudience; readers: number[]; image: string };
type Page = {
  id: string;
  owner: number | null;
  audience: Audience;
  readers: number[];
  trashed: boolean;
  /** Its link rows, each in its body or inside one of its secrets. */
  links: Array<{ handle: string; target: number | null; secret: Item | null }>;
  secrets: Item[];
  realName: Item | null;
  /** The image of a true cover with no real name beside it. */
  loneCover: string | null;
};
/** A campaign, with the accounts whose cleanup there is still open (D-261223-44). */
type Model = { id: string; roles: Array<Role | null>; archived: boolean; pages: Page[]; open: Set<number> };
type Preview = number | string | null;

const sorted = (ids: string[]) => [...ids].sort();

/** The viewer the policies read for: the actor with no preview, or a DM's Player or party, else no one (D-261206-13). */
function viewerOf(m: Model, actor: number, preview: Preview): { role: Role | null; id: number | null } {
  const role = m.roles[actor] ?? null;
  if (preview === null) return { role, id: actor };
  if (role !== "dm") return { role: null, id: null };
  if (preview === "party") return { role: "viewer", id: null };
  if (typeof preview === "number" && m.roles[preview] === "player") return { role: "player", id: preview };
  return { role: null, id: null };
}

/** The model's R, O and W for an actor in a campaign scope. */
function readable(m: Model, actor: number, p: Page, preview: Preview): boolean {
  const v = viewerOf(m, actor, preview);
  if (p.owner === actor && preview === null && m.roles[actor] !== null) return true;
  if (p.audience !== "author" && v.role === "dm") return true;
  if (p.trashed) return false;
  return (p.audience === "party" && (v.role === "player" || v.role === "viewer")) || (p.audience === "chosen" && v.role === "player" && v.id !== null && p.readers.includes(v.id));
}
/** A secret's or a real name's read: its page's R, then its own audience read for the viewer as R reads a page's. */
function itemReadable(m: Model, actor: number, p: Page, item: Item, preview: Preview): boolean {
  if (!readable(m, actor, p, preview)) return false;
  const v = viewerOf(m, actor, preview);
  if (v.role === "dm") return true;
  return (item.audience === "party" && (v.role === "player" || v.role === "viewer")) || (item.audience === "chosen" && v.role === "player" && v.id !== null && item.readers.includes(v.id));
}
function writesByRole(m: Model, actor: number, p: Page, preview: Preview): boolean {
  return (p.owner === null && viewerOf(m, actor, preview).role === "dm") || (p.owner === actor && preview === null);
}
function writable(m: Model, actor: number, p: Page): boolean {
  const role = m.roles[actor];
  if (m.archived || (role !== "dm" && role !== "player")) return false;
  return p.owner === null ? role === "dm" : p.owner === actor;
}

/** Every list of a campaign, a page's, a secret's and a real name's, in page order, each with its table. */
type Listed = { table: "pages" | Item["table"]; list: { id: string; audience: string; readers: number[] } };
const listsOf = (m: Model): Listed[] =>
  m.pages.flatMap((p): Listed[] => [{ table: "pages", list: p }, ...p.secrets.map((i) => ({ table: i.table, list: i })), ...(p.realName ? [{ table: p.realName.table, list: p.realName }] : [])]);

/**
 * What hoard_clean_readers() does to the lists it reaches when an account stops being a Player: out of each, an
 * emptied `chosen` back to `dms`. Those `keep` names it has not reached yet.
 */
function forget(m: Model, account: number, keep: (place: number) => boolean = () => false): string[] {
  const unreached: string[] = [];
  for (const [place, { list: listed }] of listsOf(m)
    .filter((l) => l.list.readers.includes(account))
    .entries()) {
    if (keep(place)) {
      unreached.push(listed.id);
      continue;
    }
    listed.readers = listed.readers.filter((r) => r !== account);
    if (listed.audience === "chosen" && listed.readers.length === 0) listed.audience = "dms";
  }
  return unreached;
}

/**
 * Cuts a cleanup off as a batch between two calls leaves it: the database's leave reached every list, since the
 * model's are short, so the account goes back into the lists the cut has not reached yet, with the checks that
 * refuse a name of somebody who is no Player off for that alone, and its row opens again.
 */
async function cutOff(m: Model, account: number, ids: string[]): Promise<void> {
  const byTable = new Map<string, string[]>();
  for (const l of listsOf(m)) if (ids.includes(l.list.id)) byTable.set(l.table, [...(byTable.get(l.table) ?? []), l.list.id]);
  await withTx(owner, async (tx) => {
    for (const [table, rows] of byTable) {
      await tx.query(`alter table ${table} disable trigger ${table}_readers_players`);
      await tx.query(`update ${table} set audience = 'chosen', readers = array(select distinct r from unnest(readers || $2::uuid) r order by r) where id = any($1::uuid[])`, [rows, accounts[account]]);
      await tx.query(`alter table ${table} enable trigger ${table}_readers_players`);
    }
    await tx.query("insert into reader_cleanups (campaign_id, account_id) values ($1, $2) on conflict do nothing", [m.id, accounts[account]]);
  });
}

/** Every secret and real name of a campaign, in page order. */
const itemsOf = (m: Model): Array<{ page: Page; item: Item }> => m.pages.flatMap((page) => [...page.secrets, ...(page.realName ? [page.realName] : [])].map((item) => ({ page, item })));

/** Sets a role as a route's change would leave it, as the owner, and the model with the trigger's work. */
/**
 * Sets a role as a route's change would leave it, as the owner, and the model with the trigger's work, refused while
 * the account's cleanup there is open when it would make a Player. Answers the cut-off to make once the change
 * commits, for a Player who stopped being one.
 */
async function setRole(m: Model, account: number, role: Role | null, cut: Cut, q: pg.ClientBase | pg.Pool = owner): Promise<(() => Promise<void>) | "waits"> {
  const id = accounts[account];
  const becomesPlayer = role === "player" && m.roles[account] !== "player";
  try {
    if (role === null) await q.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [m.id, id]);
    else await q.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3) on conflict (campaign_id, account_id) do update set role = excluded.role", [m.id, id, role]);
  } catch (err) {
    const { code, constraint } = err as { code?: string; constraint?: string };
    if (becomesPlayer && m.open.has(account) && code === "23514" && constraint === "campaign_member_waits") return "waits";
    throw err;
  }
  assert.ok(!(becomesPlayer && m.open.has(account)), "a Player again while their cleanup is open");
  const was = m.roles[account];
  m.roles[account] = role;
  if (was !== "player" || role === "player") return async () => undefined;
  const unreached = forget(m, account, (place) => cut.unreached.length > 0 && cut.unreached[place % cut.unreached.length]!);
  if (unreached.length === 0 && !cut.open) return async () => undefined;
  m.open.add(account);
  return () => cutOff(m, account, unreached);
}

const players = (roles: Array<Role | null>, picks: boolean[]) => picks.flatMap((on, i) => (on && roles[i] === "player" ? [i] : []));

test("every scope reads and writes exactly the pages, fields and links R, O and W admit, previews included, and every reader list holds only current Players", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(campaignShape, { minLength: 1, maxLength: 3 }), fc.array(stepShape, { minLength: 1, maxLength: 12 }), async (shapes, steps) => {
      await owner.query("delete from campaigns");
      const models: Model[] = [];
      for (const shape of shapes) {
        const id = randomUUID();
        const dm = accounts[shape.firstDm]!;
        await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Campaign', $2, $3)", [id, dm, shape.archived ? new Date() : null]);
        for (const [i, role] of shape.roles.entries()) {
          if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, accounts[i], role]);
        }
        const pages: Page[] = [];
        for (const page of shape.pages) {
          const readers = players(shape.roles, page.readers);
          // A chosen page always has its readers, as the checks hold it, so one with no Player to pick is only you.
          const audience: Audience = page.audience === "chosen" && readers.length === 0 ? "dms" : page.audience;
          const ownerOf = audience === "author" ? page.owner : null;
          const pageId = await insertPage(owner, {
            campaign: id,
            owner: ownerOf === null ? undefined : accounts[ownerOf],
            createdBy: ownerOf === null ? dm : undefined,
            audience: audience === "author" ? undefined : audience,
            readers: audience === "chosen" ? readers.map((r) => accounts[r]!) : undefined,
            trashedAt: page.trashed ? new Date() : null,
          });
          await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [id, pageId]);
          // Secrets and real names are a DM page's alone. A chosen one with no Player to pick is only you, as the checks hold it.
          const itemOf = async (item: { audience: ItemAudience; readers: boolean[] }, table: Item["table"]): Promise<Item> => {
            const chosen = players(shape.roles, item.readers);
            const itemAudience: ItemAudience = item.audience === "chosen" && chosen.length === 0 ? "dms" : item.audience;
            const itemReaders = itemAudience === "chosen" ? chosen : [];
            const common = { campaign: id, page: pageId, audience: itemAudience, readers: itemReaders.map((r) => accounts[r]!) };
            const itemId = table === "page_secrets" ? await insertSecret(owner, common) : await insertTrueValue(owner, { ...common, part: "title", value: "Real name" });
            const image = await insertImage(owner, { campaign: id, createdBy: dm });
            if (table === "page_secrets") await insertUse(owner, id, pageId, image, itemId);
            else await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'true_cover', $3, 0, 0, '')", [id, pageId, image]);
            return { id: itemId, table, audience: itemAudience, readers: itemReaders, image };
          };
          const secrets: Item[] = [];
          let realName: Item | null = null;
          let loneCover: string | null = null;
          if (ownerOf === null) {
            for (const s of page.secrets) secrets.push(await itemOf(s.item, "page_secrets"));
            if (page.realName) realName = await itemOf(page.realName, "page_true_values");
            else if (page.loneCover) {
              loneCover = await insertImage(owner, { campaign: id, createdBy: dm });
              await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'true_cover', $3, 0, 0, '')", [id, pageId, loneCover]);
            }
          }
          pages.push({ id: pageId, owner: ownerOf, audience, readers: audience === "chosen" ? readers : [], trashed: page.trashed, links: [], secrets, realName, loneCover });
        }
        // A link to a page of the campaign, or to none, a dead link, in a page's body or inside one of its secrets.
        const linkTo = async (page: Page, target: number | null, secret: Item | null) => {
          const to = target === null || target % (pages.length + 1) === pages.length ? null : target % (pages.length + 1);
          const handle = randomUUID();
          await owner.query(
            "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, source_secret) values ($1, $2, $3, 'body', $4, '', 0, 0, $5)",
            [page.id, handle, id, to === null ? null : pages[to]!.id, secret?.id ?? null],
          );
          page.links.push({ handle, target: to, secret });
        };
        for (const [i, { target, secrets }] of shape.pages.entries()) {
          const page = pages[i]!;
          await linkTo(page, target, null);
          for (const [j, secret] of page.secrets.entries()) await linkTo(page, secrets[j]!.target, secret);
        }
        models.push({ id, roles: shape.roles, archived: shape.archived, pages, open: new Set() });
      }

      for (const step of steps) {
        if (step.kind === "role") {
          const m = models[step.campaign % models.length]!;
          const next = [...m.roles];
          next[step.account] = step.role;
          // The trigger keeps a DM, so a change that would leave none is not a step a route can take.
          if (!next.includes("dm")) continue;
          const done = await setRole(m, step.account, step.role, step.cut);
          if (done !== "waits") await done();
        } else if (step.kind === "handover") {
          // A DM leaves, the heir made a DM first, in one transaction, as Leave with a hand-over does.
          const m = models[step.campaign % models.length]!;
          if (m.roles[step.from] !== "dm" || step.to === step.from || m.roles[step.to] === null || m.roles[step.to] === "dm") continue;
          const cuts = await withTx(owner, async (tx) => [await setRole(m, step.to, "dm", step.cut, tx), await setRole(m, step.from, null, step.cut, tx)]);
          for (const done of cuts) if (done !== "waits") await done();
        } else if (step.kind === "clean") {
          // One call of an open cleanup as the app's queue makes it, which the model's short lists end.
          const m = models[step.campaign % models.length]!;
          const open = [...m.open].sort();
          const account = open[step.cleanup % Math.max(1, open.length)];
          if (account === undefined) continue;
          await withTx(app, (tx) => tx.query("select hoard_clean_readers($1, $2)", [m.id, accounts[account]]));
          forget(m, account);
          m.open.delete(account);
        } else if (step.kind === "share") {
          const m = models[step.campaign % models.length]!;
          const dmPages = m.pages.filter((p) => p.owner === null);
          const p = dmPages[step.page % Math.max(1, dmPages.length)];
          if (!p) continue;
          const readers = step.audience === "chosen" ? players(m.roles, step.readers) : [];
          if (step.audience === "chosen" && readers.length === 0) continue;
          await owner.query("update pages set audience = $2, readers = $3 where id = $1", [p.id, step.audience, readers.map((r) => accounts[r]!).sort()]);
          Object.assign(p, { audience: step.audience, readers });
        } else if (step.kind === "reveal") {
          // A secret's or a real name's audience changed as the owner, as the audience route changes one.
          const m = models[step.campaign % models.length]!;
          const items = itemsOf(m);
          const found = items[step.item % Math.max(1, items.length)];
          if (!found) continue;
          const readers = step.to.audience === "chosen" ? players(m.roles, step.to.readers) : [];
          if (step.to.audience === "chosen" && readers.length === 0) continue;
          await owner.query(`update ${found.item.table} set audience = $2, readers = $3 where id = $1`, [found.item.id, step.to.audience, readers.map((r) => accounts[r]!).sort()]);
          Object.assign(found.item, { audience: step.to.audience, readers });
        } else if (step.kind === "trash") {
          const m = models[step.campaign % models.length]!;
          const p = m.pages[step.page % Math.max(1, m.pages.length)];
          if (!p) continue;
          p.trashed = !p.trashed;
          await owner.query("update pages set trashed_at = $2 where id = $1", [p.id, p.trashed ? new Date() : null]);
        } else if (step.kind === "archive") {
          const m = models[step.campaign % models.length]!;
          m.archived = !m.archived;
          await owner.query("update campaigns set archived_at = $2 where id = $1", [m.id, m.archived ? new Date() : null]);
        } else {
          await check(models, step);
        }

        // After every step, the stored audiences and lists are the model's, and every list holds only current Players.
        for (const m of models) {
          const { rows } = await owner.query<{ id: string; audience: Audience; readers: string[] }>("select id, audience, readers from pages where campaign_id = $1", [m.id]);
          const stored = new Map(rows.map((r) => [r.id, { audience: r.audience, readers: r.readers }]));
          for (const p of m.pages) {
            assert.deepEqual(stored.get(p.id), { audience: p.audience, readers: p.readers.map((r) => accounts[r]!).sort() }, `page ${p.id} after ${JSON.stringify(step)}`);
            for (const r of p.readers) assert.ok(m.roles[r] === "player" || m.open.has(r), "a reader list names only current Players, and accounts whose cleanup there is open");
          }
          const { rows: open } = await owner.query<{ account_id: string }>("select account_id from reader_cleanups where campaign_id = $1", [m.id]);
          assert.deepEqual(open.map((r) => r.account_id).sort(), [...m.open].map((a) => accounts[a]!).sort(), `open cleanups after ${JSON.stringify(step)}`);
          for (const a of m.open) assert.notEqual(m.roles[a], "player", "nobody is a Player where their cleanup is open");
          const items = await owner.query<{ id: string; audience: Audience; readers: string[] }>(
            "select id, audience, readers from page_secrets where campaign_id = $1 union all select id, audience, readers from page_true_values where campaign_id = $1",
            [m.id],
          );
          const storedItems = new Map(items.rows.map((r) => [r.id, { audience: r.audience, readers: r.readers }]));
          assert.equal(storedItems.size, itemsOf(m).length, "no secret or real name went but with its page");
          for (const { item } of itemsOf(m)) {
            assert.deepEqual(storedItems.get(item.id), { audience: item.audience, readers: item.readers.map((r) => accounts[r]!).sort() }, `${item.table} ${item.id} after ${JSON.stringify(step)}`);
            for (const r of item.readers) assert.ok(m.roles[r] === "player" || m.open.has(r), "a secret's or a real name's reader list names only current Players, and accounts whose cleanup there is open");
          }
        }
      }

      // Once every cleanup has ended, every list holds only current Players.
      for (const m of models) {
        for (const account of m.open) await withTx(app, (tx) => tx.query("select hoard_clean_readers($1, $2)", [m.id, accounts[account]]));
        const players = m.roles.flatMap((role, i) => (role === "player" ? [accounts[i]!] : []));
        const { rows } = await owner.query<{ n: number }>(
          `select count(*)::int as n from (select readers from pages where campaign_id = $1 union all select readers from page_secrets where campaign_id = $1
                                            union all select readers from page_true_values where campaign_id = $1) l
            where not l.readers <@ $2::uuid[]`,
          [m.id, players],
        );
        assert.equal(rows[0]!.n, 0, "every list holds only current Players once every cleanup has ended");
        assert.equal((await owner.query("select 1 from reader_cleanups where campaign_id = $1", [m.id])).rowCount, 0);
      }
    }),
    { seed, numRuns: runs ?? 100 },
  );
});

/** One check from one scope: what it reads, writes and makes, and what the column privileges and checks refuse. */
async function check(models: Model[], step: { actor: number; campaign: number | "none" | "stranger"; preview: Preview }): Promise<void> {
  const actor = accounts[step.actor]!;
  const target = typeof step.campaign === "number" ? models[step.campaign % models.length]! : null;
  const campaignId = step.campaign === "none" ? undefined : (target?.id ?? randomUUID());
  const preview = step.preview;
  const label = JSON.stringify({ step, roles: target?.roles, archived: target?.archived });
  const read = target ? target.pages.filter((p) => readable(target, step.actor, p, preview)) : [];
  const links = target
    ? read.flatMap((p) =>
        p.links
          .filter((l) => writesByRole(target, step.actor, p, preview) || l.target === null || readable(target, step.actor, target.pages[l.target]!, preview))
          .filter((l) => l.secret === null || itemReadable(target, step.actor, p, l.secret, preview))
          .map((l) => l.handle),
      )
    : [];
  const items = target ? itemsOf(target).filter(({ page, item }) => itemReadable(target, step.actor, page, item, preview)) : [];
  // Each item's image is its own and its budget the DMs', so a DM with no preview reads every one and anyone else those whose use they read.
  const dmImages = target !== null && viewerOf(target, step.actor, preview).role === "dm" && preview === null;
  // A true cover with no real name reads to a DM with no preview, who reads every DM page and every image of the DMs' budget.
  const loneCovers = target && dmImages ? target.pages.flatMap((p) => (p.loneCover ? [p.loneCover] : [])) : [];
  const images = target ? [...itemsOf(target).filter(({ page, item }) => dmImages || itemReadable(target, step.actor, page, item, preview)).map(({ item }) => item.image), ...loneCovers] : [];
  const written = target ? target.pages.filter((p) => writable(target, step.actor, p)) : [];
  const role = target?.roles[step.actor] ?? null;
  const opens = target !== null && !target.archived;
  const ownsOne = target !== null && target.pages.some((p) => p.owner === step.actor);

  const rollback = new Error("roll back");
  await withScope(app, { account: actor, campaign: campaignId }, async (tx) => {
    if (preview !== null) await tx.query("select set_config('hoard.preview', $1, true)", [typeof preview === "number" ? accounts[preview] : preview]);
    const ids = async (sql: string) => sorted((await tx.query<{ id: string }>(sql)).rows.map((r) => r.id));
    assert.deepEqual(await ids("select id from pages"), sorted(read.map((p) => p.id)), `pages read ${label}`);
    assert.deepEqual(await ids("select page_id as id from page_fields"), sorted(read.map((p) => p.id)), `fields read ${label}`);
    assert.deepEqual(await ids("select id from page_links"), sorted(links), `links read ${label}`);
    assert.deepEqual(await ids("select id from page_secrets"), sorted(items.filter((i) => i.item.table === "page_secrets").map((i) => i.item.id)), `secrets read ${label}`);
    assert.deepEqual(await ids("select id from page_true_values"), sorted(items.filter((i) => i.item.table === "page_true_values").map((i) => i.item.id)), `real names read ${label}`);
    assert.deepEqual(await ids("select asset_id as id from asset_uses"), sorted([...items.map((i) => i.item.image), ...loneCovers]), `uses inside secrets and true covers read ${label}`);
    assert.deepEqual(await ids("select id from assets"), sorted(images), `images read ${label}`);
    // A preview's writes are its read-only transaction's to refuse (docs/design/m4-audiences.md, section 5.4), so writes are checked without one.
    if (preview !== null) throw rollback;

    const changed = async (sql: string, values: unknown[] = []) => {
      await tx.query("savepoint w");
      try {
        return (await tx.query(sql, values)).rowCount;
      } catch (err) {
        const refusal = refusalOf(err);
        if (refusal !== null) return refusal;
        if ((err as { code?: string }).code === "23514") return "check";
        throw err;
      } finally {
        await tx.query("rollback to savepoint w");
      }
    };
    const linkCount = written.reduce((n, p) => n + p.links.length, 0);
    const secretCount = written.reduce((n, p) => n + p.secrets.length, 0);
    const nameCount = written.reduce((n, p) => n + (p.realName ? 1 : 0), 0);
    assert.equal(await changed("update page_secrets set body = body, audience = audience, readers = readers"), secretCount, `secrets changed ${label}`);
    assert.equal(await changed("update page_true_values set value = value, audience = audience, readers = readers"), nameCount, `real names changed ${label}`);
    assert.equal(await changed("delete from page_secrets"), secretCount, `secrets deleted ${label}`);
    assert.equal(await changed("delete from page_true_values"), nameCount, `real names deleted ${label}`);
    const coverCount = written.reduce((n, p) => n + (p.realName || p.loneCover ? 1 : 0), 0);
    assert.equal(await changed("delete from asset_uses where part = 'true_cover'"), coverCount, `true covers deleted ${label}`);
    const dmPage = target?.pages.find((p) => p.owner === null);
    if (dmPage) {
      const made = await changed("insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place) values ($1, $2, $3, 'dms', '{}', '\\x01', 0, 0)", [target!.id, dmPage.id, randomUUID()]);
      assert.equal(made, opens && role === "dm" ? 1 : "refused", `a secret made ${label}`);
    }
    const onlyMe = target?.pages.find((p) => p.owner !== null);
    if (onlyMe) {
      const made = await changed("insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place) values ($1, $2, $3, 'dms', '{}', '\\x01', 0, 0)", [target!.id, onlyMe.id, randomUUID()]);
      assert.equal(made, "refused", `a secret on an only-me page ${label}`);
    }
    // The owner of an only-me page puts an image of their own budget there as a cover, and no true cover, since no real name goes there.
    const own = target?.pages.find((p) => p.owner === step.actor);
    if (own && opens && (role === "player" || role === "dm")) {
      await tx.query("savepoint own");
      const image = await insertImage(tx, { campaign: target!.id, owner: actor });
      const use = (part: string) => changed("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, $3, $4, 0, 0, '')", [target!.id, own.id, part, image]);
      assert.equal(await use("true_cover"), "refused", `a true cover on their own only-me page ${label}`);
      assert.equal(await use("cover"), 1, `a cover on it ${label}`);
      await tx.query("rollback to savepoint own");
    }
    assert.equal(await changed("update pages set title = title"), written.length, `pages changed ${label}`);
    assert.equal(await changed("update pages set audience = audience, readers = readers"), written.length, `audiences changed ${label}`);
    assert.equal(await changed("update page_fields set updated_at = updated_at"), written.length, `fields changed ${label}`);
    assert.equal(await changed("update page_links set detached_at = detached_at"), linkCount, `links changed ${label}`);
    assert.equal(await changed("delete from page_fields"), written.length, `fields deleted ${label}`);
    assert.equal(await changed("delete from page_links"), linkCount, `links deleted ${label}`);
    assert.equal(await changed("delete from pages"), written.length, `pages deleted ${label}`);
    // A DM's page made only me stops being one the DM reads, which R refuses, and a Player's page widened fails the check.
    assert.equal(await changed("update pages set audience = 'author' where owner_id is null"), written.some((p) => p.owner === null) ? "refused" : 0, `a DM page made only me ${label}`);
    assert.equal(await changed("update pages set audience = 'party' where owner_id is not null"), written.some((p) => p.owner !== null) ? "check" : 0, `an only-me page widened ${label}`);

    const make = (audience: "dms" | "author") =>
      changed("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body) values ($1, $2, 'lore', 'New', '{new}', $3, $4, $5, '{}')", [
        randomUUID(),
        campaignId ?? target?.id ?? randomUUID(),
        audience,
        audience === "author" ? actor : null,
        actor,
      ]);
    assert.equal(await make("dms"), opens && role === "dm" ? 1 : "refused", `a DM page made ${label}`);
    assert.equal(await make("author"), opens && (role === "player" || (role === "dm" && ownsOne)) ? 1 : "refused", `an only-me page made ${label}`);
    for (const sql of ["update pages set owner_id = owner_id", "update pages set campaign_id = campaign_id", "update page_links set target_page_id = target_page_id"]) {
      assert.equal(await changed(sql), "no privilege", `${sql} ${label}`);
    }
    throw rollback;
  }).catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
}
