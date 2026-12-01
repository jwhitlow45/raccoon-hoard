import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { withScope } from "./scope.ts";

/**
 * Random campaigns, members, invites and scopes, read and written as the
 * app's role and compared with a model of section 2's policies
 * (docs/design/m2-campaigns.md, section 12, Scopes). Its invariants:
 *
 * - **Campaign scope** reads only its campaign, its members and, for a DM, its invites, and only while the actor is a member.
 * - **Account scope** reads the actor's campaigns and their members, and no invite.
 * - **A Player or Viewer changes no row** but deletes their own membership, and account scope changes none.
 * - **A DM writes only the scope's campaign:** renames it, changes and deletes its invites and members and none elsewhere, and makes an invite only as itself and only there.
 * - **The column grants** refuse a change to an invite's role or uses, or to a member's campaign, in any scope.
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

/** One campaign: each account's role or none, with a DM always, and invites made by one of its DMs. */
const campaign = fc
  .record({
    roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
    firstDm: fc.nat({ max: ACCOUNTS - 1 }),
    invites: fc.array(fc.constantFrom("player", "viewer", "dm"), { maxLength: 3 }),
  })
  .map(({ roles, firstDm, invites }) => {
    roles[firstDm] = "dm";
    return { roles, invites };
  });

/** A scope: an account, and a campaign by its place in the run, none, or one that does not exist. */
const scope = fc.record({ actor: fc.nat({ max: ACCOUNTS - 1 }), campaign: fc.oneof(fc.nat({ max: 2 }), fc.constant("none" as const), fc.constant("stranger" as const)) });

type Model = { id: string; roles: Array<Role | null>; invites: string[] };

const sorted = (ids: string[]) => [...ids].sort();

test("every scope reads and writes exactly what the policies allow", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(campaign, { minLength: 1, maxLength: 3 }), fc.array(scope, { minLength: 1, maxLength: 6 }), async (shapes, scopes) => {
      await owner.query("delete from campaigns");
      const models: Model[] = [];
      for (const shape of shapes) {
        const id = randomUUID();
        await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Campaign', $2)", [id, accounts[shape.roles.indexOf("dm")]]);
        for (const [i, role] of shape.roles.entries()) {
          if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, accounts[i], role]);
        }
        const invites: string[] = [];
        for (const role of shape.invites) {
          const invite = randomUUID();
          await owner.query(
            `insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at)
             values ($1, $2, $3, $4, $5, $6, now() + interval '7 days')`,
            [invite, id, accounts[shape.roles.indexOf("dm")], role, randomBytes(32), role === "dm" ? 1 : 6],
          );
          invites.push(invite);
        }
        models.push({ id, roles: shape.roles, invites });
      }

      for (const s of scopes) {
        const actor = accounts[s.actor]!;
        const target = typeof s.campaign === "number" ? models[s.campaign % models.length]! : null;
        const campaignId = s.campaign === "none" ? undefined : (target?.id ?? randomUUID());
        const role = (m: Model) => m.roles[s.actor] ?? null;
        const mine = models.filter((m) => role(m) !== null);
        const seen = campaignId === undefined ? mine : mine.filter((m) => m.id === campaignId);
        const expected = {
          campaigns: sorted(seen.map((m) => m.id)),
          members: sorted(seen.flatMap((m) => m.roles.flatMap((r, i) => (r ? [`${m.id}/${accounts[i]}`] : [])))),
          invites: sorted(campaignId === undefined ? [] : seen.filter((m) => role(m) === "dm").flatMap((m) => m.invites)),
        };
        const read = await withScope(app, { account: actor, campaign: campaignId }, async (tx) => ({
          campaigns: sorted((await tx.query<{ id: string }>("select id from campaigns")).rows.map((r) => r.id)),
          members: sorted((await tx.query<{ k: string }>("select campaign_id || '/' || account_id as k from campaign_members")).rows.map((r) => r.k)),
          invites: sorted((await tx.query<{ id: string }>("select id from campaign_invites")).rows.map((r) => r.id)),
        }));
        assert.deepEqual(read, expected, JSON.stringify(s));

        const actorRole = target && campaignId === target.id ? role(target) : null;
        const rollback = new Error("roll back");
        await withScope(app, { account: actor, campaign: campaignId }, async (tx) => {
          const changed = async (sql: string, values: unknown[] = []) => {
            await tx.query("savepoint w");
            const n = (await tx.query(sql, values)).rowCount;
            await tx.query("rollback to savepoint w");
            return n;
          };
          const refused = async (sql: string, values: unknown[] = []) => {
            await tx.query("savepoint w");
            await assert.rejects(tx.query(sql, values), (err: { code?: string }) => err.code === "42501", sql);
            await tx.query("rollback to savepoint w");
          };
          const invite = (campaign: string, maker: string): [string, unknown[]] => [
            "insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'player', $4, 6, now() + interval '1 day')",
            [randomUUID(), campaign, maker, randomBytes(32)],
          ];
          assert.equal(await changed("update campaigns set name = 'Renamed'"), actorRole === "dm" ? 1 : 0, "rename");
          if (actorRole === "dm" && target) {
            // Statements that read no column meet the write policies alone, so each count is the policy's own.
            const members = target.roles.filter((r) => r !== null).length;
            assert.equal(await changed("update campaign_invites set revoked_at = now()"), target.invites.length, "a DM revokes only the scope's invites");
            assert.equal(await changed("delete from campaign_invites"), target.invites.length, "a DM deletes only the scope's invites");
            assert.equal(await changed("update campaign_members set role = 'dm'"), members, "a DM changes only the scope's members");
            assert.equal(await changed("delete from campaign_members where account_id <> $1", [actor]), members - 1, "a DM removes only the scope's other members");
            assert.equal(await changed(...invite(target.id, actor)), 1, "a DM makes an invite of their own");
            const other = accounts.find((a) => a !== actor)!;
            await refused(...invite(target.id, other));
            for (const elsewhere of models.filter((m) => m.id !== target.id)) await refused(...invite(elsewhere.id, actor));
          } else {
            assert.equal(await changed("update campaign_members set role = 'dm'"), 0);
            assert.equal(await changed("update campaign_invites set revoked_at = now()"), 0);
            assert.equal(await changed("delete from campaign_invites"), 0);
            assert.equal(await changed("delete from campaigns"), 0);
            assert.equal(await changed("delete from campaign_members where account_id <> $1", [actor]), 0);
            assert.equal(await changed("delete from campaign_members where account_id = $1", [actor]), actorRole === null ? 0 : 1, "leaving, in campaign scope only");
            for (const m of models) await refused(...invite(m.id, actor));
          }
          for (const sql of ["update campaign_invites set role = 'dm'", "update campaign_invites set uses = uses + 1", "update campaign_members set campaign_id = campaign_id"]) await refused(sql);
          throw rollback;
        }).catch((err: unknown) => {
          if (err !== rollback) throw err;
        });
      }
    }),
    { seed, numRuns: runs ?? 100 },
  );
});
