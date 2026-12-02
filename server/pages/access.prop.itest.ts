import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";

/**
 * Random campaigns, members of each role, pages of both audiences with a
 * field and a link each, role changes, removals and archives, read and
 * written as the app's role and compared with a model of section 2's R and
 * W (docs/design/m3-pages.md, section 12, Page access). Its invariants:
 *
 * - **R:** a scope reads a page only in its own campaign, a `dms` page only as a DM, and an `author` page only as its owner while a member of any role.
 * - **W:** a scope changes and deletes a page only in its own open campaign, as a DM or Player, a `dms` page only as a DM and an `author` page only as its owner. So a Viewer and an archived campaign's members read and never write.
 * - **Making a page:** a DM makes `dms` pages and a Player their own `author` pages, each in the scope's open campaign and as themselves.
 * - **A child row follows its page:** its fields and links read by R and write by W of the page.
 * - **The column privileges** refuse a change to a page's audience, owner or campaign, and to a link's target, in any scope.
 * - **The role read is live:** each statement reads the role and archive the last change left.
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const ROLES = ["dm", "player", "viewer"] as const;
type Role = (typeof ROLES)[number];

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

/** A page: `dms`, or `author` with its owner by place, who may be any account, a non-member or one whose role has changed since. */
const pageShape = fc.oneof(fc.constant({ owner: null }), fc.record({ owner: fc.nat({ max: ACCOUNTS - 1 }) }));

/** One campaign: each account's role or none, a DM always, whether it is archived, and its pages, each linking one of them or none. */
const campaignShape = fc
  .record({
    roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
    firstDm: fc.nat({ max: ACCOUNTS - 1 }),
    archived: fc.boolean(),
    pages: fc.array(fc.record({ page: pageShape, target: fc.option(fc.nat(), { nil: null }) }), { maxLength: 6 }),
  })
  .map((shape) => {
    shape.roles[shape.firstDm] = "dm";
    return shape;
  });

/** A step: a role change or removal, an archive or reopening, or a check from one scope, its campaign by place, none or one that does not exist. */
const stepShape = fc.oneof(
  fc.record({ kind: fc.constant("role" as const), campaign: fc.nat(), account: fc.nat({ max: ACCOUNTS - 1 }), role: fc.option(fc.constantFrom(...ROLES), { nil: null }) }),
  fc.record({ kind: fc.constant("archive" as const), campaign: fc.nat() }),
  fc.record({ kind: fc.constant("check" as const), actor: fc.nat({ max: ACCOUNTS - 1 }), campaign: fc.oneof(fc.nat(), fc.constant("none" as const), fc.constant("stranger" as const)) }),
);

type Page = { id: string; owner: number | null; links: number };
type Model = { id: string; roles: Array<Role | null>; archived: boolean; pages: Page[] };

const sorted = (ids: string[]) => [...ids].sort();

/** The model's R and W for an actor in a campaign scope. */
function readable(m: Model, actor: number, p: Page): boolean {
  const role = m.roles[actor];
  return p.owner === null ? role === "dm" : p.owner === actor && role !== null;
}
function writable(m: Model, actor: number, p: Page): boolean {
  const role = m.roles[actor];
  if (m.archived || (role !== "dm" && role !== "player")) return false;
  return p.owner === null ? role === "dm" : p.owner === actor;
}

test("every scope reads and writes exactly the pages, fields and links R and W admit", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(campaignShape, { minLength: 1, maxLength: 3 }), fc.array(stepShape, { minLength: 1, maxLength: 10 }), async (shapes, steps) => {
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
        for (const { page } of shape.pages) {
          const pageId = await insertPage(owner, { campaign: id, owner: page.owner === null ? undefined : accounts[page.owner], createdBy: page.owner === null ? dm : undefined });
          await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [id, pageId]);
          pages.push({ id: pageId, owner: page.owner, links: 0 });
        }
        for (const [i, { target }] of shape.pages.entries()) {
          if (target === null) continue;
          await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [
            pages[i]!.id,
            randomUUID(),
            id,
            pages[target % pages.length]!.id,
          ]);
          pages[i]!.links++;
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
          const account = accounts[step.account];
          if (step.role === null) await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [m.id, account]);
          else {
            await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3) on conflict (campaign_id, account_id) do update set role = excluded.role", [m.id, account, step.role]);
          }
          m.roles = next;
          continue;
        }
        if (step.kind === "archive") {
          const m = models[step.campaign % models.length]!;
          m.archived = !m.archived;
          await owner.query("update campaigns set archived_at = $2 where id = $1", [m.id, m.archived ? new Date() : null]);
          continue;
        }

        const actor = accounts[step.actor]!;
        const target = typeof step.campaign === "number" ? models[step.campaign % models.length]! : null;
        const campaignId = step.campaign === "none" ? undefined : (target?.id ?? randomUUID());
        const label = JSON.stringify({ step, roles: target?.roles, archived: target?.archived });
        const read = target ? target.pages.filter((p) => readable(target, step.actor, p)) : [];
        const written = target ? target.pages.filter((p) => writable(target, step.actor, p)) : [];
        const role = target?.roles[step.actor] ?? null;
        const opens = target !== null && !target.archived;

        const rollback = new Error("roll back");
        await withScope(app, { account: actor, campaign: campaignId }, async (tx) => {
          const ids = async (sql: string) => sorted((await tx.query<{ id: string }>(sql)).rows.map((r) => r.id));
          assert.deepEqual(await ids("select id from pages"), sorted(read.map((p) => p.id)), `pages read ${label}`);
          assert.deepEqual(await ids("select page_id as id from page_fields"), sorted(read.map((p) => p.id)), `fields read ${label}`);
          assert.deepEqual(await ids("select source_page_id as id from page_links"), sorted(read.flatMap((p) => Array<string>(p.links).fill(p.id))), `links read ${label}`);

          const changed = async (sql: string, values: unknown[] = []) => {
            await tx.query("savepoint w");
            try {
              return (await tx.query(sql, values)).rowCount;
            } catch (err) {
              const refusal = refusalOf(err);
              if (refusal === null) throw err;
              return refusal;
            } finally {
              await tx.query("rollback to savepoint w");
            }
          };
          const links = written.reduce((n, p) => n + p.links, 0);
          assert.equal(await changed("update pages set title = title"), written.length, `pages changed ${label}`);
          assert.equal(await changed("update page_fields set updated_at = updated_at"), written.length, `fields changed ${label}`);
          assert.equal(await changed("update page_links set detached_at = detached_at"), links, `links changed ${label}`);
          assert.equal(await changed("delete from page_fields"), written.length, `fields deleted ${label}`);
          assert.equal(await changed("delete from page_links"), links, `links deleted ${label}`);
          assert.equal(await changed("delete from pages"), written.length, `pages deleted ${label}`);

          const make = (audience: "dms" | "author") =>
            changed("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body) values ($1, $2, 'lore', 'New', '{new}', $3, $4, $5, '{}')", [
              randomUUID(),
              campaignId ?? target?.id ?? randomUUID(),
              audience,
              audience === "author" ? actor : null,
              actor,
            ]);
          assert.equal(await make("dms"), opens && role === "dm" ? 1 : "refused", `a DM page made ${label}`);
          assert.equal(await make("author"), opens && role === "player" ? 1 : "refused", `an only-me page made ${label}`);
          for (const sql of ["update pages set audience = audience", "update pages set owner_id = owner_id", "update pages set campaign_id = campaign_id", "update page_links set target_page_id = target_page_id"]) {
            assert.equal(await changed(sql), "no privilege", `${sql} ${label}`);
          }
          throw rollback;
        }).catch((err: unknown) => {
          if (err !== rollback) throw err;
        });
      }
    }),
    { seed, numRuns: runs ?? 100 },
  );
});
