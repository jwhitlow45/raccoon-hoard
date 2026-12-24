import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import type { Campaign } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Random renames, archives, reopens and deletions of one campaign, sent at
 * once by its two DMs through two app instances, each with its own pool
 * (docs/design/m2-campaigns.md, section 12, Races: these routes against
 * each other under the campaign's lock). The named invariants:
 *
 * - **One order explains every answer**: some order of the requests, run
 *   one at a time on a model of section 5.1, gives each request the answer
 *   it got (its status, and a changed campaign's name and archived state)
 *   and leaves the row as it is, so no two changes interleave.
 * - **A refusal changes nothing**: the model leaves its state as it was
 *   for a refused request, so the row matches only if the refusal changed
 *   nothing either.
 * - **Members go only with their campaign**: the campaign keeps its three
 *   members until it is deleted, and then none are left.
 */

const { seed, runs } = runSettings(process.env);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
const pools: pg.Pool[] = [];
const apps: FastifyInstance[] = [];
let dms: Array<{ id: string; cookie: string }>;
let player: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  for (let i = 0; i < 2; i++) {
    const pool = testPool({ connectionString: db.url });
    pools.push(pool);
    apps.push(await buildApp({ config, pool, log: new LogCapture(), dist: null }));
  }
  const store = new SessionStore(pools[0]!, { name: "hoard", secure: false });
  dms = [];
  for (let i = 0; i < 2; i++) {
    const id = await insertAccount(owner);
    const row = await withTx(pools[0]!, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    assert.ok(row);
    dms.push({ id, cookie: row.token });
  }
  player = await insertAccount(owner);
});

after(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await Promise.all(pools.map((p) => p.end()));
  await owner?.end();
  await db?.drop();
});

/** The names a run uses: the first name, and the names its renames give. */
const NAMES = ["Lanterns of Vel", "The Long Road", "Under the Drowned Moon"] as const;

type Op = { kind: "rename"; to: number } | { kind: "archive" } | { kind: "reopen" } | { kind: "delete"; typed: number };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("rename" as const), to: fc.integer({ min: 1, max: NAMES.length - 1 }) }),
  fc.record({ kind: fc.constant("archive" as const) }),
  fc.record({ kind: fc.constant("reopen" as const) }),
  fc.record({ kind: fc.constant("delete" as const), typed: fc.nat({ max: NAMES.length - 1 }) }),
);

/** A request: what it does, which DM sends it, through which app, and how long after the others it starts. */
const request = fc.record({ op, dm: fc.nat({ max: 1 }), app: fc.nat({ max: 1 }), wait: fc.nat({ max: 4 }) });

type Model = { exists: boolean; name: string; archived: boolean };
/** What a request answered: its status, and for a `200` the campaign's name and whether it is archived. */
type Seen = { status: number; name?: string; archived?: boolean };

/** One request run alone on the model, as section 5.1 says: the answer it gives and the state after it. */
function step(state: Model, o: Op): { seen: Seen; after: Model } {
  if (!state.exists) return { seen: { status: 404 }, after: state };
  switch (o.kind) {
    case "rename":
      if (state.archived) return { seen: { status: 409 }, after: state };
      return { seen: { status: 200, name: NAMES[o.to], archived: false }, after: { ...state, name: NAMES[o.to]! } };
    case "archive":
      return { seen: { status: 200, name: state.name, archived: true }, after: { ...state, archived: true } };
    case "reopen":
      return { seen: { status: 200, name: state.name, archived: false }, after: { ...state, archived: false } };
    case "delete":
      if (NAMES[o.typed] !== state.name) return { seen: { status: 400 }, after: state };
      return { seen: { status: 204 }, after: { ...state, exists: false } };
  }
}

/** Whether some order of the requests, each run alone, gives every answer seen and ends at `final`. */
function explained(start: Model, ops: Op[], seen: Seen[], final: Model): boolean {
  const search = (state: Model, left: number[]): boolean => {
    if (left.length === 0) return state.exists === final.exists && (!state.exists || (state.name === final.name && state.archived === final.archived));
    return left.some((i, at) => {
      const { seen: expected, after } = step(state, ops[i]!);
      if (JSON.stringify(expected) !== JSON.stringify(seen[i])) return false;
      return search(after, [...left.slice(0, at), ...left.slice(at + 1)]);
    });
  };
  return search(start, ops.map((_, i) => i));
}

async function send(o: Op, who: { cookie: string }, on: FastifyInstance, id: string): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${who.cookie}`, ...(await pageSession(owner, who.cookie)) };
  const [method, url, body] =
    o.kind === "rename"
      ? (["POST", `/api/campaigns/${id}/name`, { name: NAMES[o.to] }] as const)
      : o.kind === "delete"
        ? (["DELETE", `/api/campaigns/${id}`, { name: NAMES[o.typed] }] as const)
        : (["POST", `/api/campaigns/${id}/${o.kind}`, {}] as const);
  return on.inject({ method, url, remoteAddress: freshIp(), headers, payload: JSON.stringify(body) });
}

function seenOf(res: LightMyRequestResponse): Seen {
  if (res.statusCode !== 200) return { status: res.statusCode };
  const { campaign } = res.json<{ campaign: Campaign }>();
  return { status: 200, name: campaign.name, archived: campaign.archived };
}

test("renames, archives, reopens and deletions sent at once by two DMs through two app instances answer as if one ran at a time", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.array(request, { minLength: 2, maxLength: 5 }), async (startArchived, requests) => {
      const id = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, NAMES[0], dms[0]!.id, startArchived]);
      for (const [account, role] of [
        [dms[0]!.id, "dm"],
        [dms[1]!.id, "dm"],
        [player, "player"],
      ] as const) {
        await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, account, role]);
      }
      const answers = await Promise.all(
        requests.map(async (r) => {
          await delay(r.wait);
          return send(r.op, dms[r.dm]!, apps[r.app]!, id);
        }),
      );
      const seen = answers.map(seenOf);
      for (const [i, res] of answers.entries()) assert.ok([200, 204, 400, 404, 409].includes(res.statusCode), `request ${i}: ${res.statusCode} ${res.body}`);
      const { rows } = await owner.query<{ name: string; archived: boolean }>("select name, archived_at is not null as archived from campaigns where id = $1", [id]);
      const final: Model = rows[0] ? { exists: true, ...rows[0] } : { exists: false, name: "", archived: false };
      const ops = requests.map((r) => r.op);
      assert.ok(explained({ exists: true, name: NAMES[0], archived: startArchived }, ops, seen, final), `no order explains ${JSON.stringify({ ops, seen, final })}`);
      const members = (await owner.query<{ n: number }>("select count(*)::int as n from campaign_members where campaign_id = $1", [id])).rows[0]!.n;
      assert.equal(members, final.exists ? 3 : 0);
    }),
    { seed, numRuns: runs ?? 60 },
  );
});

test("the model's check refuses answers no order explains", () => {
  const start: Model = { exists: true, name: NAMES[0], archived: false };
  const renameThenArchive: Op[] = [{ kind: "rename", to: 1 }, { kind: "archive" }];
  // A rename that answered an archived campaign under its new name, as two interleaved changes would.
  assert.equal(explained(start, renameThenArchive, [{ status: 200, name: NAMES[1], archived: true }, { status: 200, name: NAMES[1], archived: true }], { exists: true, name: NAMES[1], archived: true }), false);
  assert.equal(explained(start, renameThenArchive, [{ status: 200, name: NAMES[1], archived: false }, { status: 200, name: NAMES[1], archived: true }], { exists: true, name: NAMES[1], archived: true }), true);
  // A deletion by the old name after a rename that answered first.
  const renameAndDelete: Op[] = [
    { kind: "rename", to: 1 },
    { kind: "delete", typed: 0 },
  ];
  assert.equal(explained(start, renameAndDelete, [{ status: 200, name: NAMES[1], archived: false }, { status: 204 }], { exists: false, name: "", archived: false }), false);
  assert.equal(explained(start, renameAndDelete, [{ status: 404 }, { status: 204 }], { exists: false, name: "", archived: false }), true);
});
