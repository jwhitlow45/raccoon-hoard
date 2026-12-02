import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { SlowLimits } from "../auth/ratelimit.ts";
import { FakeTransport, RecordingLog } from "../fixtures/mailFakes.ts";
import { insertAccount, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { isNotice, KIND_RULES, NOTICE_KINDS, NOTICE_PLACES_PER_KIND, type InviteMail, type Lane, type MailKind, type NoticeKind } from "./budgets.ts";
import { MailQueue, type MailJob, type Prepared } from "./queue.ts";
import { testEmail } from "./texts.ts";

/**
 * The queue under random sequences of events: jobs of every kind queued
 * for three accounts and for addresses with none, a DM's campaign invite
 * emails among them, bursts of one account's
 * security notices, sends that finish or fail whenever the test lets them,
 * address changes and deletions through another instance, and deletions
 * here that also drop this process's waiting jobs. A model of the queue runs beside it and says what each job
 * should do. Its invariants:
 *
 * - **One at a time:** the transport never holds more than one send.
 * - **Protected first:** the job that runs next is the oldest protected one, or the oldest anonymous one when no protected job waits.
 * - **Charged when sent:** a budget's rows are exactly the sends it allowed, never a job that was skipped, dropped or still waiting.
 * - **The rule holds at the send:** an email reaches the transport only while its account exists, and for reset, confirm and account-exists mail only while it still has the address the job recorded, and for a change link only while the link works.
 * - **One end each:** every job queued ends in exactly one sent, failed, skipped or dropped line, in the order the model gives.
 * - **Notices per account and kind:** at most one of one account's security notices of each kind waits at once, and one more of that kind is dropped as `lane_full` when it asks, whatever waits of the other kinds.
 */

const { seed, runs } = runSettings(process.env);
const ORIGIN = "https://hoard.example.com";
const addressKey = (email: string) => createHmac("sha256", "prop").update(email).digest("hex");
const KINDS = Object.keys(KIND_RULES) as MailKind[];
const STRANGERS = ["new1@example.com", "new2@example.com"];

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let other: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  other = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
});

after(async () => {
  await pool?.end();
  await other?.end();
  await db?.drop();
});

type Enqueue = { t: "enqueue"; kind: MailKind; account: number; invite: number; live: boolean; stranger: number };
type Event =
  | Enqueue
  /** Security notices for one account in a row, as a member changing their password again and again causes, which reaches the account's caps. */
  | { t: "notices"; account: number; kinds: NoticeKind[] }
  | { t: "release"; ok: boolean }
  | { t: "change"; account: number }
  | { t: "delete"; account: number; here: boolean };

const eventArb: fc.Arbitrary<Event> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant("enqueue" as const), kind: fc.constantFrom(...KINDS), account: fc.nat(2), invite: fc.nat(3), live: fc.boolean(), stranger: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("notices" as const), account: fc.nat(2), kinds: fc.array(fc.constantFrom<NoticeKind>(...NOTICE_KINDS), { minLength: 2, maxLength: 5 }) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant("release" as const), ok: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("change" as const), account: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("delete" as const), account: fc.nat(2), here: fc.boolean() }) },
);

type ModelJob = { n: number; kind: MailKind; lane: Lane; invite: InviteMail | null; live: boolean; to: string; account: { id: string; email: string } | null };

/**
 * Two sign-up invites and a campaign invite, of one use each, so 3 sends a
 * day spend one's own budget within a run. The campaign invite's mail is
 * charged to its maker's budget and the campaign invites' server-wide one
 * too, never to the sign-up invites' `mail:invited`.
 */
const INVITES: InviteMail[] = [
  { id: "00000000-0000-4000-8000-000000000001", maxUses: 1 },
  { id: "00000000-0000-4000-8000-000000000002", maxUses: 1 },
  { id: "00000000-0000-4000-8000-000000000003", maxUses: 1, campaign: { madeBy: "00000000-0000-4000-8000-000000000009" } },
];
type Line = { msg: string; fields: Record<string, unknown> };

test("the queue does what its model says under random queues, sends, failures, address changes and deletions", { timeout: 300_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(eventArb, { minLength: 5, maxLength: 70 }), async (events) => {
      await pool.query("delete from rate_events");
      await pool.query("delete from users");
      const accounts: Array<{ id: string; email: string | null }> = [];
      for (let i = 0; i < 3; i++) {
        const email = `a${i}@example.com`;
        accounts.push({ id: await insertAccount(pool, { email }), email });
      }
      const log = new RecordingLog();
      const transport = new FakeTransport();
      const queue = new MailQueue({ pool, limits: new SlowLimits(pool), transport, addressKey, log });

      // The model.
      const lanes: Record<Lane, ModelJob[]> = { protected: [], anonymous: [] };
      let inFlight: ModelJob | null = null;
      const counts = new Map<string, number>();
      const expected: Line[] = [];
      let made = 0;
      let changes = 0;
      /** Whether the job at the transport got there in this step, before any later change could follow it. */
      let justSent = false;
      const ids = (job: ModelJob) => (job.account ? { accountId: job.account.id } : {});

      /** What the worker does until it waits on a send or has nothing left. */
      const runModel = () => {
        while (inFlight === null) {
          const job = lanes.protected.shift() ?? lanes.anonymous.shift();
          if (!job) return;
          const rule = KIND_RULES[job.kind];
          const slots = rule.charges(addressKey(job.to), job.account?.id ?? null, job.invite);
          const spent = slots.find((s) => (counts.get(s.key) ?? 0) >= s.budget.limit);
          if (spent) {
            expected.push({ msg: "email skipped", fields: { kind: job.kind, ...ids(job), limit: spent.family } });
            continue;
          }
          const now = job.account ? accounts.find((a) => a.id === job.account?.id) : undefined;
          let reason: string | null = null;
          if (rule.recheck !== "none") {
            if (!now || now.email === null) reason = "account_gone";
            else if (rule.recheck === "address" && now.email !== job.account?.email) reason = "address_changed";
            else if (rule.recheck === "link" && !job.live) reason = "link_dead";
          }
          if (reason) {
            expected.push({ msg: "email dropped", fields: { kind: job.kind, ...ids(job), reason } });
            continue;
          }
          for (const s of slots) counts.set(s.key, (counts.get(s.key) ?? 0) + 1);
          inFlight = job;
          justSent = true;
        }
      };

      /** Waits until the real worker waits on a send or has nothing to do. */
      const settle = () => Promise.race([queue.idle(), transport.started()]);

      const check = async (step: string) => {
        assert.ok(transport.maxInFlight <= 1, `one at a time, ${step}`);
        assert.deepEqual(queue.waiting(), { protected: lanes.protected.length, anonymous: lanes.anonymous.length }, `the lanes, ${step}`);
        const pending = transport.pending[0];
        assert.equal(pending?.mail.email.subject, inFlight ? `job ${inFlight.n}` : undefined, `the job at the transport, ${step}`);
        if (justSent && inFlight?.account) {
          // The rule holds at the send. A change made once it is at the transport is the accepted case: SMTP cannot take a send back.
          const { rows } = await pool.query<{ email: string }>("select email from users where id = $1", [inFlight.account.id]);
          const rule = KIND_RULES[inFlight.kind].recheck;
          if (rule !== "none") assert.ok(rows[0], `an email for a deleted account reached the transport, ${step}`);
          if (rule === "address") assert.equal(rows[0]?.email, inFlight.account.email, `an email for an old address reached the transport, ${step}`);
          if (rule === "link") assert.ok(inFlight.live, `a dead change link reached the transport, ${step}`);
        }
        const actual = log.lines.map((l) => ({ msg: l.msg, fields: l.fields }));
        assert.deepEqual(actual, expected, `one end each, in the model's order, ${step}`);
      };

      try {
        const steps = events.flatMap((e): Array<Exclude<Event, { t: "notices" }>> =>
          e.t === "notices" ? e.kinds.map((kind): Enqueue => ({ t: "enqueue", kind, account: e.account, invite: 0, live: true, stranger: 0 })) : [e],
        );
        for (const [i, e] of steps.entries()) {
          const step = `event ${i} ${JSON.stringify(e)}`;
          justSent = false;
          if (e.t === "enqueue") {
            const n = ++made;
            const holder = accounts[e.account];
            const bound = e.kind !== "signup" && holder && holder.email !== null ? { id: holder.id, email: holder.email } : null;
            // A kind bound to an account is queued only for one that exists now, as a route would.
            if (e.kind !== "signup" && !bound) continue;
            // A campaign invite email goes to any address, one with an account or none, and is bound to its DM.
            const to = e.kind === "signup" || e.kind === "campaign_invite" ? (STRANGERS[e.stranger] ?? "new1@example.com") : e.kind === "email_change" || e.kind === "address_taken" ? `moved${n}@example.com` : (bound?.email ?? "");
            // Event 0 carries no invite, and 1 to 3 the three invites.
            const invite = e.kind === "signup" || e.kind === "account_exists" ? (INVITES[e.invite - 1] ?? null) : null;
            const job: MailJob = {
              kind: e.kind,
              ...(invite ? { invite } : {}),
              ...(bound ? { account: bound } : {}),
              async prepare(_tx, charge) {
                await charge(e.kind, to, bound?.id);
                const prepared: Prepared = { kind: e.kind, to, email: { ...testEmail(ORIGIN), subject: `job ${n}` } };
                if (bound) prepared.account = bound;
                if (e.kind === "email_change") prepared.linkLive = async () => e.live;
                return prepared;
              },
            };
            const modelJob: ModelJob = { n, kind: e.kind, lane: KIND_RULES[e.kind].lane(invite !== null), invite, live: e.live, to, account: bound };
            const noticesWaiting = bound && isNotice(e.kind) ? lanes[modelJob.lane].filter((j) => j.kind === e.kind && j.account?.id === bound.id).length : 0;
            if (noticesWaiting >= NOTICE_PLACES_PER_KIND) {
              expected.push({ msg: "email dropped", fields: { kind: e.kind, ...ids(modelJob), reason: "lane_full" } });
              assert.equal(queue.enqueue(job), false, step);
            } else {
              expected.push({ msg: "email queued", fields: { kind: e.kind, ...ids(modelJob) } });
              lanes[modelJob.lane].push(modelJob);
              runModel();
              assert.ok(queue.enqueue(job));
            }
          } else if (e.t === "release") {
            if (!inFlight) continue;
            const done: ModelJob = inFlight;
            if (e.ok) {
              transport.release();
              expected.push({ msg: "email sent", fields: { kind: done.kind, ...ids(done) } });
            } else {
              transport.release(Object.assign(new Error(`550 <${done.to}>: rejected`), { responseCode: 550 }));
              expected.push({ msg: "email failed", fields: { kind: done.kind, ...ids(done), responseCode: 550 } });
            }
            inFlight = null;
            runModel();
          } else if (e.t === "change") {
            const a = accounts[e.account];
            if (!a || a.email === null) continue;
            a.email = `a${e.account}-v${++changes}@example.com`;
            await other.query("update users set email = $1 where id = $2", [a.email, a.id]);
          } else {
            const a = accounts[e.account];
            if (!a || a.email === null) continue;
            a.email = null;
            await other.query("delete from users where id = $1", [a.id]);
            if (e.here) {
              assert.equal(queue.dropAccount(a.id), lanes.protected.concat(lanes.anonymous).filter((j) => j.account?.id === a.id).length, step);
              for (const name of ["protected", "anonymous"] as const) {
                for (const j of lanes[name]) if (j.account?.id === a.id) expected.push({ msg: "email dropped", fields: { kind: j.kind, accountId: a.id, reason: "account_deleted" } });
                lanes[name] = lanes[name].filter((j) => j.account?.id !== a.id);
              }
            }
          }
          await settle();
          await check(step);
        }
        // Charged when sent: the database's rows are the model's sends.
        const { rows } = await pool.query<{ key: string; n: number }>("select key, count(*)::int as n from rate_events group by key");
        assert.deepEqual(new Map(rows.map((r) => [r.key, r.n])), new Map([...counts].filter(([, n]) => n > 0)), "charged when sent");
      } finally {
        transport.auto = true;
        while (transport.release()) {
          // Let the held send go, so close can finish.
        }
        await queue.close();
      }
    }),
    { seed, numRuns: runs ?? 30 },
  );
});
