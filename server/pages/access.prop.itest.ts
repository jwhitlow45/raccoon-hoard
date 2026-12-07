import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";

/**
 * Random campaigns, members of each role, pages of every audience, in the
 * trash or not, with a field and a link each, role changes, removals,
 * rejoins, hand-overs, shares, trash moves and archives, read and written
 * as the app's role, with and without a preview, and compared with a model
 * of R, O and W (docs/design/m3-pages.md, section 12, Page access, grown by
 * docs/design/m4-audiences.md, sections 1 and 2 and section 12's Page
 * access row). Its invariants:
 *
 * - **R:** a scope reads a page only in its own campaign: as a DM any page but an only-me one, as its owner an only-me page while a member of any role, and outside the trash, as a Player or Viewer a `party` page and as a Player a `chosen` page that lists them.
 * - **A preview** reads as the Player or the party a DM of the scope's campaign names, never the DM's own only-me pages, and as no one for anyone else or anything else.
 * - **A link row** reads under R of its source, and for a reader who is not O of the source only when its target is null or readable (D-261206-7).
 * - **W:** a scope changes and deletes a page only in its own open campaign, as a DM or Player, a page with no owner only as a DM and an only-me page only as its owner. So a Viewer, an archived campaign's members, and a Player who reads a shared page write none of it.
 * - **Making a page:** a DM makes `dms` pages, and an only-me page of their own only while they own one there, and a Player their own `author` pages, each in the scope's open campaign and as themselves (D-261206-45).
 * - **The column privileges and checks** let a writer change a page's audience and readers, refuse a DM's page made only me and a Player's widened, and refuse a change to a page's owner or campaign, and to a link's target, in any scope.
 * - **Reader lists** hold only current Players after every step, a Player who leaves, is removed or changes role leaving every list, an emptied `chosen` falling back to `dms`, and a rejoin starting in none (D-261206-3).
 * - **The role read is live:** each statement reads the role and archive the last change left.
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

/** A page: a DM page of an audience, whose chosen readers are picked from the campaign's Players, or an only-me page with its owner by place, who may be any account, a non-member or one whose role has changed since. */
const pageShape = fc.record({
  audience: fc.constantFrom<Audience>("dms", "party", "chosen", "author"),
  owner: fc.nat({ max: ACCOUNTS - 1 }),
  readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
  trashed: fc.boolean(),
  target: fc.option(fc.nat(), { nil: null }),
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

/** A preview a transaction sets: none, the party, an account by place, or text that is neither. */
const previewShape = fc.oneof(fc.constant(null), fc.constant("party" as const), fc.nat({ max: ACCOUNTS - 1 }), fc.constantFrom("Party", "nobody", "00000000-0000-4000-8000-000000000000"));

/** A step: a role change, removal or rejoin, a hand-over, a share, a trash move, an archive or reopening, or a check from one scope, its campaign by place, none or one that does not exist. */
const stepShape = fc.oneof(
  fc.record({ kind: fc.constant("role" as const), campaign: fc.nat(), account: fc.nat({ max: ACCOUNTS - 1 }), role: fc.option(fc.constantFrom(...ROLES), { nil: null }) }),
  fc.record({ kind: fc.constant("handover" as const), campaign: fc.nat(), from: fc.nat({ max: ACCOUNTS - 1 }), to: fc.nat({ max: ACCOUNTS - 1 }) }),
  fc.record({ kind: fc.constant("share" as const), campaign: fc.nat(), page: fc.nat(), audience: fc.constantFrom<Audience>("dms", "party", "chosen"), readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }) }),
  fc.record({ kind: fc.constant("trash" as const), campaign: fc.nat(), page: fc.nat() }),
  fc.record({ kind: fc.constant("archive" as const), campaign: fc.nat() }),
  fc.record({ kind: fc.constant("check" as const), actor: fc.nat({ max: ACCOUNTS - 1 }), campaign: fc.oneof(fc.nat(), fc.constant("none" as const), fc.constant("stranger" as const)), preview: previewShape }),
);

type Page = { id: string; owner: number | null; audience: Audience; readers: number[]; trashed: boolean; links: Array<{ handle: string; target: number | null }> };
type Model = { id: string; roles: Array<Role | null>; archived: boolean; pages: Page[] };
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
function writesByRole(m: Model, actor: number, p: Page, preview: Preview): boolean {
  return (p.owner === null && viewerOf(m, actor, preview).role === "dm") || (p.owner === actor && preview === null);
}
function writable(m: Model, actor: number, p: Page): boolean {
  const role = m.roles[actor];
  if (m.archived || (role !== "dm" && role !== "player")) return false;
  return p.owner === null ? role === "dm" : p.owner === actor;
}

/** What hoard_forget_reader() does when an account stops being a Player: out of every list, an emptied `chosen` back to `dms`. */
function forget(m: Model, account: number): void {
  for (const p of m.pages) {
    if (!p.readers.includes(account)) continue;
    p.readers = p.readers.filter((r) => r !== account);
    if (p.audience === "chosen" && p.readers.length === 0) p.audience = "dms";
  }
}

/** Sets a role as a route's change would leave it, as the owner, and the model with the trigger's work. */
async function setRole(m: Model, account: number, role: Role | null, q: pg.ClientBase | pg.Pool = owner): Promise<void> {
  const id = accounts[account];
  if (role === null) await q.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [m.id, id]);
  else await q.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3) on conflict (campaign_id, account_id) do update set role = excluded.role", [m.id, id, role]);
  if (m.roles[account] === "player" && role !== "player") forget(m, account);
  m.roles[account] = role;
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
          pages.push({ id: pageId, owner: ownerOf, audience, readers: audience === "chosen" ? readers : [], trashed: page.trashed, links: [] });
        }
        for (const [i, { target }] of shape.pages.entries()) {
          // A link to a page of the campaign, or to none, a dead link.
          const to = target === null || target % (pages.length + 1) === pages.length ? null : target % (pages.length + 1);
          const handle = randomUUID();
          await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [
            pages[i]!.id,
            handle,
            id,
            to === null ? null : pages[to]!.id,
          ]);
          pages[i]!.links.push({ handle, target: to });
        }
        models.push({ id, roles: shape.roles, archived: shape.archived, pages });
      }

      for (const step of steps) {
        if (step.kind === "role") {
          const m = models[step.campaign % models.length]!;
          const next = [...m.roles];
          next[step.account] = step.role;
          // The trigger keeps a DM, so a change that would leave none is not a step a route can take.
          if (!next.includes("dm")) continue;
          await setRole(m, step.account, step.role);
        } else if (step.kind === "handover") {
          // A DM leaves, the heir made a DM first, in one transaction, as Leave with a hand-over does.
          const m = models[step.campaign % models.length]!;
          if (m.roles[step.from] !== "dm" || step.to === step.from || m.roles[step.to] === null || m.roles[step.to] === "dm") continue;
          await withTx(owner, async (tx) => {
            await setRole(m, step.to, "dm", tx);
            await setRole(m, step.from, null, tx);
          });
        } else if (step.kind === "share") {
          const m = models[step.campaign % models.length]!;
          const dmPages = m.pages.filter((p) => p.owner === null);
          const p = dmPages[step.page % Math.max(1, dmPages.length)];
          if (!p) continue;
          const readers = step.audience === "chosen" ? players(m.roles, step.readers) : [];
          if (step.audience === "chosen" && readers.length === 0) continue;
          await owner.query("update pages set audience = $2, readers = $3 where id = $1", [p.id, step.audience, readers.map((r) => accounts[r]!).sort()]);
          Object.assign(p, { audience: step.audience, readers });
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
            for (const r of p.readers) assert.equal(m.roles[r], "player", "a reader list names only current Players");
          }
        }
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
    ? read.flatMap((p) => p.links.filter((l) => writesByRole(target, step.actor, p, preview) || l.target === null || readable(target, step.actor, target.pages[l.target]!, preview)).map((l) => l.handle))
    : [];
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
