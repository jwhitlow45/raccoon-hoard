import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { SlowLimits } from "../auth/ratelimit.ts";
import { insertAccount, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { loggerOptions } from "../log.ts";
import { LogCapture } from "../testing.ts";
import { CAMPAIGN_INVITE_PLACES, INVITED_BY, INVITED_PLACES, inviteMailBudget, LANE_SIZE, MAIL_BUDGETS, NOTICE_KINDS, NOTICE_PLACES, type InviteMail, type MailKind } from "./budgets.ts";
import { FakeTransport, RecordingLog } from "../fixtures/mailFakes.ts";
import { MailQueue, type BoundAccount, type MailJob, type Prepared } from "./queue.ts";
import { testEmail } from "./texts.ts";

/**
 * The mail queue on Postgres (docs/design/m1-accounts.md, sections 5 and
 * 6, and section 11's Limits, Deletion and Email rows). The jobs here are
 * the tests' own, one per kind, since the routes that queue the real ones
 * arrive later in milestone 1: each charges its kind and sends a fixed
 * text, so what is checked is the queue's part, the lanes, the charge, the
 * rule before the send and the log.
 */

const ORIGIN = "https://hoard.example.com";
const ADDRESS_KEY = Buffer.alloc(32, 9);
const addressKey = (email: string) => createHmac("sha256", ADDRESS_KEY).update(email).digest("hex");

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
/** A second pool on the same database: another app instance, or the admin command. */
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

beforeEach(async () => {
  await pool.query("delete from rate_events");
  await pool.query("delete from users");
});

let log: RecordingLog;
let transport: FakeTransport;
let queue: MailQueue;

beforeEach(() => {
  log = new RecordingLog();
  transport = new FakeTransport();
  queue = new MailQueue({ pool, limits: new SlowLimits(pool), transport, addressKey, log });
});

afterEach(async () => {
  transport.auto = true;
  while (transport.release()) {
    // Let every held send go, so the worker can finish.
  }
  await queue.close();
});

type JobOptions = { to: string; account?: BoundAccount; invite?: InviteMail; linkLive?: boolean; marker?: string };

/** A sign-up invite as its jobs carry it, which the queue charges by its ID and uses. */
function anInvite(maxUses = 5): InviteMail {
  return { id: randomUUID(), maxUses };
}
const INVITE = anInvite();

/** A campaign invite as its sign-up jobs carry it, made by `madeBy`, whose own budget its mail spends too. */
function aCampaignInvite(maxUses = 5, madeBy: string = randomUUID()): InviteMail {
  return { id: randomUUID(), maxUses, campaign: { madeBy } };
}

const NOTICES = NOTICE_KINDS;

/** A job of one kind that charges it, then sends a fixed text. `marker` names it in the subject, so a test can tell sends apart. */
function job(kind: MailKind, opts: JobOptions): MailJob {
  return {
    kind,
    ...(opts.invite ? { invite: opts.invite } : {}),
    ...(opts.account ? { account: opts.account } : {}),
    async prepare(_tx, charge) {
      await charge(kind, opts.to, opts.account?.id);
      const prepared: Prepared = { kind, to: opts.to, email: { ...testEmail(ORIGIN), subject: opts.marker ?? kind } };
      if (opts.account) prepared.account = opts.account;
      if (kind === "email_change") prepared.linkLive = async () => opts.linkLive ?? true;
      return prepared;
    },
  };
}

async function account(email = `${randomUUID().slice(0, 8)}@example.com`): Promise<BoundAccount> {
  return { id: await insertAccount(pool, { email }), email };
}

async function rows(key: string): Promise<number> {
  const { rows: r } = await pool.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
  return r[0]?.n ?? 0;
}

/** Fills a budget's window as if earlier sends had taken it. */
async function spend(key: string, n: number): Promise<void> {
  await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2)", [key, n]);
}

async function drain(): Promise<void> {
  transport.auto = true;
  while (transport.release()) {
    // Everything held goes now.
  }
  await queue.idle();
}

describe("the worker", () => {
  test("sends one email at a time, and protected mail before anonymous mail queued earlier", async () => {
    const a = await account();
    assert.ok(queue.enqueue(job("signup", { to: "first@example.com", marker: "anonymous 1" })));
    await transport.started();
    assert.ok(queue.enqueue(job("signup", { to: "second@example.com", marker: "anonymous 2" })));
    assert.ok(queue.enqueue(job("password_changed", { to: a.email, account: a, marker: "notice" })));
    assert.ok(queue.enqueue(job("signup", { to: "invitee@example.com", invite: INVITE, marker: "invited" })));
    assert.deepEqual(queue.waiting(), { protected: 2, anonymous: 1 });
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["anonymous 1", "notice", "invited", "anonymous 2"],
    );
    assert.equal(transport.maxInFlight, 1);
    assert.equal(log.of("email sent").length, 4);
  });

  test("a full lane drops the email and logs it, and the other lane keeps its own room", async () => {
    queue.enqueue(job("signup", { to: "held@example.com" }));
    await transport.started();
    for (let i = 0; i < LANE_SIZE; i++) assert.ok(queue.enqueue(job("signup", { to: `r${i}@example.com` })), String(i));
    assert.equal(queue.enqueue(job("signup", { to: "one-more@example.com" })), false);
    assert.deepEqual(log.of("email dropped").at(-1), { kind: "signup", reason: "lane_full" });
    assert.equal(log.lines.find((l) => l.msg === "email dropped")?.level, "warn");
    // With the transport blocked and the anonymous lane full, a notice, a member's link and an invited sign-up still enqueue.
    const a = await account();
    assert.ok(queue.enqueue(job("password_changed", { to: a.email, account: a })));
    assert.ok(queue.enqueue(job("confirm", { to: a.email, account: a })));
    assert.ok(queue.enqueue(job("signup", { to: "invitee@example.com", invite: INVITE })));
    // Spread over accounts and kinds, so none passes its one waiting notice of a kind.
    const others = await Promise.all(Array.from({ length: Math.ceil((LANE_SIZE - 3) / NOTICES.length) }, () => account()));
    for (let i = 3; i < LANE_SIZE; i++) {
      const m = others[(i - 3) % others.length]!;
      assert.ok(queue.enqueue(job(NOTICES[Math.floor((i - 3) / others.length)]!, { to: m.email, account: m })), String(i));
    }
    assert.equal(queue.enqueue(job("password_reset", { to: a.email, account: a })), false);
    assert.deepEqual(queue.waiting(), { protected: LANE_SIZE, anonymous: LANE_SIZE });
  });

  test("a job that fails or breaks its rules is logged, and the next one still runs", async () => {
    const a = await account();
    const b = await account();
    const broken: MailJob[] = [
      { kind: "reset", prepare: async () => ({ kind: "reset", to: a.email, email: testEmail(ORIGIN), account: a }) },
      {
        kind: "confirm",
        account: a,
        prepare: async (_tx, charge) => {
          await charge("confirm", b.email, b.id);
          return { kind: "confirm", to: b.email, email: testEmail(ORIGIN), account: b };
        },
      },
      {
        kind: "reset",
        prepare: async (tx) => {
          await tx.query("select * from no_such_table");
          return null;
        },
      },
      { kind: "reset", prepare: async () => null },
    ];
    for (const j of broken) queue.enqueue(j);
    queue.enqueue(job("reset", { to: a.email, account: a, marker: "after" }));
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["after"],
    );
    const failed = log.lines.filter((l) => l.msg === "email failed");
    assert.equal(failed.length, 3);
    assert.ok(failed.every((l) => l.level === "error"));
    assert.match(String((failed[0]?.fields.err as Error).message), /was not charged/);
    assert.match(String((failed[1]?.fields.err as Error).message), /must name that account/);
    assert.deepEqual(log.of("email dropped"), [{ kind: "reset", reason: "nothing_to_send" }]);
  });

  test("a job queued while the worker finishes its last one is still sent", async () => {
    // Each depth queues the job a few microtasks after the last send's line, so one of them lands after the worker's loop has
    // found nothing left and before it has marked itself stopped, the moment a lost wake-up would strand the job.
    for (let depth = 0; depth < 8; depth++) {
      const lines = new RecordingLog();
      const later = (n: number, fn: () => void): void => (n === 0 ? fn() : queueMicrotask(() => later(n - 1, fn)));
      let queued = false;
      const log = {
        info: (fields: Record<string, unknown>, msg: string) => {
          lines.info(fields, msg);
          if (msg === "email sent" && !queued) {
            queued = true;
            later(depth, () => q.enqueue(job("signup", { to: "late@example.com", marker: "late" })));
          }
        },
        warn: lines.warn.bind(lines),
        error: lines.error.bind(lines),
      };
      const sent = new FakeTransport();
      sent.auto = true;
      const q: MailQueue = new MailQueue({ pool, limits: new SlowLimits(pool), transport: sent, addressKey, log });
      q.enqueue(job("signup", { to: "first@example.com", marker: "first" }));
      await q.idle();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await q.idle();
      assert.deepEqual(
        sent.sent.map((m) => m.email.subject),
        ["first", "late"],
        `depth ${depth}`,
      );
      await q.close();
      await pool.query("delete from rate_events");
    }
  });

  test("a logger that throws inside the worker stops neither it nor the jobs after", async () => {
    let thrown = 0;
    const lines = new RecordingLog();
    const log = {
      info: (fields: Record<string, unknown>, msg: string) => {
        if (msg === "email sent" && thrown++ === 0) throw new Error("the log is full");
        lines.info(fields, msg);
      },
      warn: lines.warn.bind(lines),
      error: lines.error.bind(lines),
    };
    const sent = new FakeTransport();
    sent.auto = true;
    const q = new MailQueue({ pool, limits: new SlowLimits(pool), transport: sent, addressKey, log });
    try {
      q.enqueue(job("signup", { to: "first@example.com", marker: "first" }));
      q.enqueue(job("signup", { to: "second@example.com", marker: "second" }));
      await q.idle();
      assert.deepEqual(
        sent.sent.map((m) => m.email.subject),
        ["first", "second"],
      );
    } finally {
      await q.close();
    }
  });

  test("close drops what waits and logs each, waits for the send in flight, and takes nothing after", async () => {
    queue.enqueue(job("signup", { to: "held@example.com" }));
    await transport.started();
    queue.enqueue(job("signup", { to: "waiting@example.com" }));
    const closed = queue.close();
    transport.release();
    await closed;
    assert.equal(transport.sent.length, 1);
    assert.deepEqual(log.of("email dropped"), [{ kind: "signup", reason: "closed" }]);
    assert.equal(queue.enqueue(job("signup", { to: "late@example.com" })), false);
    assert.equal(log.of("email dropped").length, 2);
  });
});

describe("the charge, at send time", () => {
  test("is taken when the email is sent, never when it is queued", async () => {
    const to = "bree@example.com";
    for (let i = 0; i < 5; i++) queue.enqueue(job("signup", { to, marker: `r${i}` }));
    await transport.started();
    assert.equal(await rows(`mail:to:${addressKey(to)}`), 1, "only the email being sent is charged");
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["r0", "r1", "r2"],
    );
    assert.equal(await rows(`mail:to:${addressKey(to)}`), MAIL_BUDGETS.to.limit);
    assert.deepEqual(log.of("email skipped"), [
      { kind: "signup", limit: "mail:to" },
      { kind: "signup", limit: "mail:to" },
    ]);
  });

  test("a budget's count survives a restart: a new queue on another pool sees the sends before it", async () => {
    const to = "bree@example.com";
    for (let i = 0; i < MAIL_BUDGETS.to.limit; i++) queue.enqueue(job("signup", { to }));
    await drain();
    await queue.close();
    const restarted = new MailQueue({ pool: other, limits: new SlowLimits(other), transport, addressKey, log });
    try {
      restarted.enqueue(job("signup", { to, marker: "after the restart" }));
      await restarted.idle();
      assert.equal(transport.sent.length, MAIL_BUDGETS.to.limit);
      assert.deepEqual(log.of("email skipped"), [{ kind: "signup", limit: "mail:to" }]);
    } finally {
      await restarted.close();
    }
  });

  test("a skip at a later budget writes nothing, not even the address's slot", async () => {
    const to = "bree@example.com";
    await spend("mail:members", MAIL_BUDGETS.members.limit);
    queue.enqueue(job("reset", { to }));
    await drain();
    assert.equal(transport.sent.length, 0);
    assert.equal(await rows(`mail:to:${addressKey(to)}`), 0);
    assert.deepEqual(log.of("email skipped"), [{ kind: "reset", limit: "mail:members" }]);
  });

  test("a job's own writes go only with its send: a skip leaves them unwritten", async () => {
    const to = "bree@example.com";
    await spend(`mail:to:${addressKey(to)}`, MAIL_BUDGETS.to.limit);
    queue.enqueue({
      kind: "reset",
      async prepare(tx, charge) {
        await charge("reset", to);
        await tx.query("insert into rate_events (key, at) values ('marker', now())");
        return { kind: "reset", to, email: testEmail(ORIGIN) };
      },
    });
    await drain();
    assert.equal(await rows("marker"), 0);
  });

  test("mail:to counts by the key the caller passes, so rate_events never holds an address", async () => {
    const a = await account("otter@example.com");
    queue.enqueue(job("reset", { to: a.email, account: a }));
    queue.enqueue(job("signup", { to: "new@example.com" }));
    await drain();
    const { rows: keys } = await pool.query<{ key: string }>("select key from rate_events order by key");
    assert.deepEqual(keys.map((k) => k.key).sort(), [`mail:to:${addressKey("new@example.com")}`, `mail:to:${addressKey(a.email)}`, "mail:members", "mail:open"].sort());
    assert.ok(keys.every((k) => !k.key.includes("@")));
  });

  test("each kind takes its own budgets", async () => {
    const a = await account();
    const CAMPAIGN = aCampaignInvite();
    const cases: Array<[MailJob, string[]]> = [
      [job("signup", { to: "open@example.com" }), [`mail:to:${addressKey("open@example.com")}`, "mail:open"]],
      [job("signup", { to: "invited@example.com", invite: INVITE }), [`mail:to:${addressKey("invited@example.com")}`, `mail:invite:${INVITE.id}`, "mail:invited"]],
      [job("account_exists", { to: a.email, account: a }), [`mail:to:${addressKey(a.email)}`, "mail:members"]],
      [job("account_exists", { to: a.email, account: a, invite: INVITE }), [`mail:to:${addressKey(a.email)}`, `mail:invite:${INVITE.id}`, "mail:invited"]],
      [job("signup", { to: "joining@example.com", invite: CAMPAIGN }), [`mail:to:${addressKey("joining@example.com")}`, `mail:invite:${CAMPAIGN.id}`, `mail:invited-by:${CAMPAIGN.campaign!.madeBy}`, "mail:campaign-invited"]],
      [job("account_exists", { to: a.email, account: a, invite: CAMPAIGN }), [`mail:to:${addressKey(a.email)}`, `mail:invite:${CAMPAIGN.id}`, `mail:invited-by:${CAMPAIGN.campaign!.madeBy}`, "mail:campaign-invited"]],
      [job("reset", { to: a.email, account: a }), [`mail:to:${addressKey(a.email)}`, "mail:members"]],
      [job("confirm", { to: a.email, account: a }), [`mail:account:${a.id}`]],
      [job("email_change", { to: "new@example.com", account: a }), [`mail:account:${a.id}`, `mail:dest:${addressKey("new@example.com")}`, "mail:changes"]],
      [job("address_taken", { to: "taken@example.com", account: a }), [`mail:account:${a.id}`, `mail:dest:${addressKey("taken@example.com")}`, "mail:changes"]],
      [job("password_changed", { to: a.email, account: a }), [`notice:password_changed:${a.id}`]],
      [job("password_reset", { to: a.email, account: a }), [`notice:password_reset:${a.id}`]],
      [job("email_changed", { to: a.email, account: a }), [`notice:email_changed:${a.id}`]],
      // A DM's invite email: the DM's own, the recipient's and the server's, never mail:to, which is for mail a request without a session causes.
      [job("campaign_invite", { to: "player@example.com", account: a }), [`mail:inviter:${a.id}`, `mail:invitee:${addressKey("player@example.com")}`, "mail:campaign-invites"]],
    ];
    for (const [j, keys] of cases) {
      await pool.query("delete from rate_events");
      queue.enqueue(j);
      await drain();
      const { rows: got } = await pool.query<{ key: string }>("select key from rate_events");
      assert.deepEqual(got.map((r) => r.key).sort(), keys.sort(), j.kind);
    }
    assert.equal(transport.sent.length, cases.length);
  });

  test("a notice still goes when mail:to is spent, and the notices have a budget of their own", async () => {
    const a = await account();
    await spend(`mail:to:${addressKey(a.email)}`, MAIL_BUDGETS.to.limit);
    await spend("mail:members", MAIL_BUDGETS.members.limit);
    queue.enqueue(job("reset", { to: a.email, account: a, marker: "reset" }));
    // One at a time, so the account never has a notice of a kind waiting.
    for (let i = 0; i <= MAIL_BUDGETS.notice.limit; i++) {
      queue.enqueue(job("password_changed", { to: a.email, account: a, marker: `notice ${i}` }));
      await drain();
    }
    assert.equal(transport.sent.length, MAIL_BUDGETS.notice.limit);
    assert.ok(transport.sent.every((m) => m.email.subject.startsWith("notice")));
    assert.deepEqual(log.of("email skipped"), [
      { kind: "reset", accountId: a.id, limit: "mail:to" },
      { kind: "password_changed", accountId: a.id, limit: "notice" },
    ]);
  });

  test("a member's own mail has its allowance per account", async () => {
    const a = await account();
    const b = await account();
    for (let i = 0; i <= MAIL_BUDGETS.account.limit; i++) queue.enqueue(job("confirm", { to: a.email, account: a }));
    queue.enqueue(job("confirm", { to: b.email, account: b, marker: "b" }));
    await drain();
    assert.equal(transport.sent.length, MAIL_BUDGETS.account.limit + 1);
    assert.deepEqual(log.of("email skipped"), [{ kind: "confirm", accountId: a.id, limit: "mail:account" }]);
  });

  test("a flood of anonymous mail spends the members' bucket and fills its lane, and an invitee's link and a member's own link still go first", async () => {
    const member = await account();
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    await spend("mail:members", MAIL_BUDGETS.members.limit);
    for (let i = 0; i < LANE_SIZE; i++) queue.enqueue(job("reset", { to: `target${i}@example.com` }));
    assert.equal(queue.enqueue(job("reset", { to: "more@example.com" })), false);
    queue.enqueue(job("signup", { to: "invitee@example.com", invite: INVITE, marker: "invitee" }));
    queue.enqueue(job("confirm", { to: member.email, account: member, marker: "member" }));
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["held", "invitee", "member"],
    );
    assert.equal(log.of("email skipped").length, LANE_SIZE);
  });
});

describe("an invite's share", () => {
  test("one invite causes at most 3 emails a day for each of its uses, and the other invitees' links still go", async () => {
    const leaked = anInvite(2);
    const kept = anInvite(1);
    const limit = inviteMailBudget(leaked.maxUses).limit;
    assert.equal(limit, 6);
    for (let i = 0; i < limit + 3; i++) queue.enqueue(job("signup", { to: `stranger${i}@example.com`, invite: leaked, marker: "leaked" }));
    for (let i = 0; i < 3; i++) queue.enqueue(job("signup", { to: `invitee${i}@example.com`, invite: kept, marker: "kept" }));
    await drain();
    assert.equal(transport.sent.filter((m) => m.email.subject === "leaked").length, limit);
    assert.equal(transport.sent.filter((m) => m.email.subject === "kept").length, 3);
    assert.deepEqual(
      log.of("email skipped"),
      Array.from({ length: 3 }, () => ({ kind: "signup", limit: "mail:invite" })),
    );
    assert.equal(await rows(`mail:invite:${leaked.id}`), limit);
    assert.equal(await rows("mail:invited"), limit + 3);
  });

  test("an invite's skipped send writes nothing, its link included", async () => {
    const inv = anInvite(1);
    await spend(`mail:invite:${inv.id}`, inviteMailBudget(inv.maxUses).limit);
    let ran = false;
    const marked: MailJob = {
      kind: "signup",
      invite: inv,
      async prepare(tx, charge) {
        await charge("signup", "late@example.com");
        ran = true;
        await tx.query("insert into rate_events (key, at) values ('written-after-the-charge', now())");
        return { kind: "signup", to: "late@example.com", email: testEmail(ORIGIN) };
      },
    };
    queue.enqueue(marked);
    await drain();
    assert.equal(ran, false);
    assert.equal(await rows("written-after-the-charge"), 0);
    assert.equal(await rows("mail:invited"), 0, "the invitees' server-wide bucket is untouched");
    assert.equal(transport.sent.length, 0);
  });

  test("with the transport blocked, one invite's sign-ups take at most half the protected lane, and a notice and a member's link still enqueue", async () => {
    const member = await account();
    const leaked = anInvite(50);
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    for (let i = 0; i < INVITED_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `stranger${i}@example.com`, invite: leaked })), String(i));
    assert.equal(queue.enqueue(job("signup", { to: "one-more@example.com", invite: leaked })), false);
    assert.equal(queue.enqueue(job("account_exists", { to: member.email, account: member, invite: anInvite() })), false, "nor another invite's");
    assert.deepEqual(log.of("email dropped").at(-1), { kind: "account_exists", accountId: member.id, reason: "lane_full" });
    assert.ok(queue.enqueue(job("password_changed", { to: member.email, account: member, marker: "notice" })));
    assert.ok(queue.enqueue(job("confirm", { to: member.email, account: member, marker: "member" })));
    // Spread over accounts and kinds, so none passes its one waiting notice of a kind.
    const others = await Promise.all(Array.from({ length: Math.ceil((LANE_SIZE - INVITED_PLACES - 2) / NOTICES.length) }, () => account()));
    for (let i = 2; i < LANE_SIZE - INVITED_PLACES; i++) {
      const m = others[(i - 2) % others.length]!;
      assert.ok(queue.enqueue(job(NOTICES[Math.floor((i - 2) / others.length)]!, { to: m.email, account: m })), String(i));
    }
    assert.deepEqual(queue.waiting(), { protected: LANE_SIZE, anonymous: 0 });
    await drain();
    assert.ok(transport.sent.some((m) => m.email.subject === "notice"));
    assert.ok(transport.sent.some((m) => m.email.subject === "member"));
  });

  test("with the transport blocked, campaign sign-ups take at most 25 of the invited places, the owner's sign-up invites the other 25, and a notice and a member's link still enqueue", async () => {
    assert.equal(CAMPAIGN_INVITE_PLACES, 25);
    const member = await account();
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    // Many DMs' invites, so no one invite's or DM's budget is what stops them.
    for (let i = 0; i < CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `joining${i}@example.com`, invite: aCampaignInvite() })), String(i));
    assert.equal(queue.enqueue(job("signup", { to: "one-more@example.com", invite: aCampaignInvite() })), false);
    assert.equal(queue.enqueue(job("account_exists", { to: member.email, account: member, invite: aCampaignInvite() })), false, "an existing account's email from a campaign invite counts too");
    assert.deepEqual(log.of("email dropped").at(-1), { kind: "account_exists", accountId: member.id, reason: "lane_full" });
    for (let i = 0; i < INVITED_PLACES - CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `owners${i}@example.com`, invite: anInvite(), marker: "owner's" })), `owner's ${i}`);
    assert.equal(queue.enqueue(job("signup", { to: "past-the-half@example.com", invite: anInvite() })), false, "the invited places are 50 in all");
    assert.ok(queue.enqueue(job("password_changed", { to: member.email, account: member, marker: "notice" })));
    assert.ok(queue.enqueue(job("confirm", { to: member.email, account: member, marker: "member" })));
    assert.deepEqual(queue.waiting(), { protected: INVITED_PLACES + 2, anonymous: 0 });
    await drain();
    assert.equal(transport.sent.filter((m) => m.email.subject === "owner's").length, INVITED_PLACES - CAMPAIGN_INVITE_PLACES);
    assert.ok(transport.sent.some((m) => m.email.subject === "notice"));
    assert.ok(transport.sent.some((m) => m.email.subject === "member"));
  });

  test("with the transport blocked, the owner's sign-up invites waiting first leave campaign sign-ups their 25, and filling the invited places leaves none", async () => {
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    for (let i = 0; i < INVITED_PLACES - CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `owners${i}@example.com`, invite: anInvite() })), `owner's ${i}`);
    for (let i = 0; i < CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `joining${i}@example.com`, invite: aCampaignInvite() })), `campaign ${i}`);
    assert.equal(queue.enqueue(job("signup", { to: "one-more@example.com", invite: aCampaignInvite() })), false);
    assert.equal(queue.enqueue(job("signup", { to: "owners-more@example.com", invite: anInvite() })), false, "the invited places are 50 in all");
  });

  test("with the transport blocked, campaign invite emails and campaign sign-ups share the 25 campaign places, the owner's sign-up invites keep their 25, and a member's link and a notice still enqueue", async () => {
    const member = await account();
    const dms = await Promise.all(Array.from({ length: 5 }, () => account()));
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    // Invite emails from many DMs and sign-ups from many campaign invites, mixed, so no one budget is what stops them.
    for (let i = 0; i < CAMPAIGN_INVITE_PLACES; i++) {
      const queued = i % 2 === 0 ? job("campaign_invite", { to: `invited${i}@example.com`, account: dms[i % dms.length]!, marker: "emailed" }) : job("signup", { to: `joining${i}@example.com`, invite: aCampaignInvite() });
      assert.ok(queue.enqueue(queued), String(i));
    }
    assert.equal(queue.enqueue(job("campaign_invite", { to: "one-more@example.com", account: dms[0]! })), false, "an invite email past the 25");
    assert.deepEqual(log.of("email dropped").at(-1), { kind: "campaign_invite", accountId: dms[0]!.id, reason: "lane_full" });
    assert.equal(queue.enqueue(job("signup", { to: "one-more@example.com", invite: aCampaignInvite() })), false, "a campaign sign-up past the 25");
    for (let i = 0; i < INVITED_PLACES - CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `owners${i}@example.com`, invite: anInvite(), marker: "owner's" })), `owner's ${i}`);
    assert.equal(queue.enqueue(job("signup", { to: "past-the-half@example.com", invite: anInvite() })), false, "the invited places are 50 in all");
    assert.ok(queue.enqueue(job("confirm", { to: member.email, account: member, marker: "member" })));
    assert.ok(queue.enqueue(job("password_changed", { to: member.email, account: member, marker: "notice" })));
    assert.deepEqual(queue.waiting(), { protected: INVITED_PLACES + 2, anonymous: 0 });
    await drain();
    assert.equal(transport.sent.filter((m) => m.email.subject === "emailed").length, Math.ceil(CAMPAIGN_INVITE_PLACES / 2));
    assert.equal(transport.sent.filter((m) => m.email.subject === "owner's").length, INVITED_PLACES - CAMPAIGN_INVITE_PLACES);
    assert.ok(transport.sent.some((m) => m.email.subject === "member"));
    assert.ok(transport.sent.some((m) => m.email.subject === "notice"));
  });

  test("with the transport blocked, the owner's sign-up invites waiting first leave invite emails their 25 of the 50", async () => {
    const dm = await account();
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    for (let i = 0; i < INVITED_PLACES - CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("signup", { to: `owners${i}@example.com`, invite: anInvite() })), `owner's ${i}`);
    for (let i = 0; i < CAMPAIGN_INVITE_PLACES; i++) assert.ok(queue.enqueue(job("campaign_invite", { to: `invited${i}@example.com`, account: dm })), `emailed ${i}`);
    assert.equal(queue.enqueue(job("campaign_invite", { to: "one-more@example.com", account: dm })), false);
  });

  test("one DM sends at most 20 invite emails a day, one address gets at most 3 from every campaign, the server 100 an hour, and none of them spends another mail budget", async () => {
    const [dm, other] = [await account(), await account()];
    await spend(`mail:inviter:${dm.id}`, 19);
    queue.enqueue(job("campaign_invite", { to: "a@example.com", account: dm, marker: "last of the day" }));
    queue.enqueue(job("campaign_invite", { to: "b@example.com", account: dm, marker: "one too many" }));
    await drain();
    assert.deepEqual(log.of("email skipped"), [{ kind: "campaign_invite", accountId: dm.id, limit: "mail:inviter" }]);
    await spend(`mail:invitee:${addressKey("popular@example.com")}`, 2);
    queue.enqueue(job("campaign_invite", { to: "popular@example.com", account: other, marker: "third" }));
    queue.enqueue(job("campaign_invite", { to: "popular@example.com", account: other, marker: "fourth" }));
    await drain();
    assert.deepEqual(log.of("email skipped").at(-1), { kind: "campaign_invite", accountId: other.id, limit: "mail:invitee" });
    await spend("mail:campaign-invites", MAIL_BUDGETS.campaignInvites.limit);
    queue.enqueue(job("campaign_invite", { to: "late@example.com", account: other, marker: "late" }));
    queue.enqueue(job("signup", { to: "joining@example.com", invite: aCampaignInvite(), marker: "campaign sign-up" }));
    await drain();
    assert.deepEqual(log.of("email skipped").at(-1), { kind: "campaign_invite", accountId: other.id, limit: "mail:campaign-invites" });
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["last of the day", "third", "campaign sign-up"],
    );
    assert.equal(await rows("mail:invited"), 0);
    assert.equal(await rows("mail:campaign-invited"), 1, "invite emails and the sign-ups they lead to have budgets of their own");
  });

  test("one DM's invites cause at most 50 sign-up emails a day, every campaign invite 100 an hour, and neither spends the owner's invites' budget", async () => {
    const maker = randomUUID();
    const mine = [aCampaignInvite(50, maker), aCampaignInvite(50, maker)];
    await spend(`mail:invited-by:${maker}`, INVITED_BY.limit - 1);
    queue.enqueue(job("signup", { to: "first@example.com", invite: mine[0]!, marker: "first" }));
    queue.enqueue(job("signup", { to: "second@example.com", invite: mine[1]!, marker: "second" }));
    queue.enqueue(job("signup", { to: "theirs@example.com", invite: aCampaignInvite(), marker: "theirs" }));
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["first", "theirs"],
    );
    assert.deepEqual(log.of("email skipped"), [{ kind: "signup", limit: "mail:invited-by" }]);
    await spend("mail:campaign-invited", MAIL_BUDGETS.campaignInvited.limit);
    queue.enqueue(job("signup", { to: "late@example.com", invite: aCampaignInvite(), marker: "late" }));
    queue.enqueue(job("signup", { to: "owners@example.com", invite: anInvite(), marker: "owner's" }));
    await drain();
    assert.deepEqual(log.of("email skipped").at(-1), { kind: "signup", limit: "mail:campaign-invited" });
    assert.ok(transport.sent.some((m) => m.email.subject === "owner's"));
    assert.ok(!transport.sent.some((m) => m.email.subject === "late"));
    assert.equal(await rows("mail:invited"), 1);
  });

  test("with the transport blocked, members' own links and email changes take at most the protected lane's first 75 places, and the last 25 stay for notices", async () => {
    const members = [await account(), await account(), await account()];
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    const memberKinds = ["email_change", "address_taken", "confirm"] as const;
    for (let i = 0; i < LANE_SIZE - NOTICE_PLACES; i++) {
      const m = members[i % members.length]!;
      const kind = memberKinds[i % memberKinds.length]!;
      assert.ok(queue.enqueue(job(kind, { to: kind === "confirm" ? m.email : `change${i}@example.com`, account: m })), `${kind} ${i}`);
    }
    for (const kind of memberKinds) {
      assert.equal(queue.enqueue(job(kind, { to: kind === "confirm" ? members[0]!.email : "one-more@example.com", account: members[0]! })), false, kind);
      assert.deepEqual(log.of("email dropped").at(-1), { kind, accountId: members[0]!.id, reason: "lane_full" });
    }
    assert.equal(queue.enqueue(job("signup", { to: "invitee@example.com", invite: INVITE })), false, "nor an invited sign-up");
    // Spread over accounts of their own and kinds, so none passes its one waiting notice of a kind.
    const noticed = await Promise.all(Array.from({ length: Math.ceil(NOTICE_PLACES / NOTICES.length) }, () => account()));
    for (let i = 0; i < NOTICE_PLACES; i++) {
      const kind = NOTICES[Math.floor(i / noticed.length)]!;
      const m = noticed[i % noticed.length]!;
      assert.ok(queue.enqueue(job(kind, { to: m.email, account: m, marker: `notice ${i}` })), `${kind} ${i}`);
    }
    assert.deepEqual(queue.waiting(), { protected: LANE_SIZE, anonymous: 0 });
    assert.equal(queue.enqueue(job("password_changed", { to: members[1]!.email, account: members[1]! })), false, "a full lane is full for a notice too");
    await drain();
    for (let i = 0; i < NOTICE_PLACES; i++) assert.ok(transport.sent.some((m) => m.email.subject === `notice ${i}`), String(i));
  });

  test("with the transport blocked, one account's security notices wait in one place for each kind, the next dropped and logged, while its links and another account's notices still enqueue", async () => {
    const [member, other] = [await account(), await account()];
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
    for (const [i, kind] of NOTICES.entries()) assert.ok(queue.enqueue(job(kind, { to: member.email, account: member, marker: `notice ${i}` })), kind);
    for (const kind of NOTICES) {
      assert.equal(queue.enqueue(job(kind, { to: member.email, account: member })), false, kind);
      assert.deepEqual(log.of("email dropped").at(-1), { kind, accountId: member.id, reason: "lane_full" });
    }
    assert.ok(queue.enqueue(job("confirm", { to: member.email, account: member, marker: "link" })), "the account's own link is not a notice");
    assert.ok(queue.enqueue(job("password_changed", { to: other.email, account: other, marker: "other" })), "another account's notice");
    await drain();
    assert.ok(queue.enqueue(job("password_changed", { to: member.email, account: member, marker: "after" })), "a sent notice frees its place");
    await drain();
    const subjects = transport.sent.map((m) => m.email.subject);
    const wanted = [...NOTICES.keys()].map((i) => `notice ${i}`).concat("link", "other", "after");
    for (const subject of wanted) assert.ok(subjects.includes(subject), subject);
    assert.equal(subjects.length, wanted.length + 1, "the held send and those, none of the dropped");
  });

  // SEC-17: whoever has taken an account can change its password at will, and must not be able to keep the email change notice from the old address.
  test("with the transport blocked, no number of an account's notices of other kinds keeps a notice of one kind out of the lane", async () => {
    for (const kind of NOTICES) {
      const m = await account();
      transport.auto = false;
      queue.enqueue(job("signup", { to: `held-${kind}@example.com`, marker: "held" }));
      await transport.started();
      for (const otherKind of NOTICES.filter((k) => k !== kind)) {
        for (let i = 0; i < 5; i++) queue.enqueue(job(otherKind, { to: m.email, account: m }));
      }
      assert.ok(queue.enqueue(job(kind, { to: m.email, account: m, marker: `${kind} ${m.id}` })), kind);
      await drain();
      assert.ok(transport.sent.some((s) => s.email.subject === `${kind} ${m.id}`), kind);
    }
  });

  test("no number of an account's notices of other kinds spends the budget of a notice of one kind", async () => {
    for (const kind of NOTICES) {
      const m = await account();
      for (const otherKind of NOTICES.filter((k) => k !== kind)) {
        // One at a time, each sent before the next asks, so only the budget can stop them.
        for (let i = 0; i < MAIL_BUDGETS.notice.limit; i++) {
          queue.enqueue(job(otherKind, { to: m.email, account: m }));
          await drain();
        }
        queue.enqueue(job(otherKind, { to: m.email, account: m }));
        await drain();
        assert.deepEqual(log.of("email skipped").at(-1), { kind: otherKind, accountId: m.id, limit: "notice" }, `${otherKind} spent its own budget`);
      }
      queue.enqueue(job(kind, { to: m.email, account: m, marker: `${kind} ${m.id}` }));
      await drain();
      assert.ok(transport.sent.some((s) => s.email.subject === `${kind} ${m.id}`), kind);
    }
  });
});

describe("the rule before each send", () => {
  /** Holds the worker on a first send, so the jobs after it wait while the test changes accounts. */
  async function holdWorker(): Promise<void> {
    queue.enqueue(job("signup", { to: "held@example.com", marker: "held" }));
    await transport.started();
  }

  test("reset, confirm and you-already-have-an-account mail drop once the address changes, through another instance", async () => {
    const a = await account("old@example.com");
    await holdWorker();
    queue.enqueue(job("reset", { to: a.email, account: a }));
    queue.enqueue(job("confirm", { to: a.email, account: a }));
    queue.enqueue(job("account_exists", { to: a.email, account: a }));
    await other.query("update users set email = 'new@example.com' where id = $1", [a.id]);
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["held"],
    );
    assert.deepEqual(log.of("email dropped"), [
      { kind: "confirm", accountId: a.id, reason: "address_changed" },
      { kind: "reset", accountId: a.id, reason: "address_changed" },
      { kind: "account_exists", accountId: a.id, reason: "address_changed" },
    ]);
  });

  test("a change notice to the old address and the address-taken email still go after an address change", async () => {
    const a = await account("old@example.com");
    await holdWorker();
    queue.enqueue(job("email_changed", { to: a.email, account: a, marker: "notice" }));
    queue.enqueue(job("address_taken", { to: "taken@example.com", account: a, marker: "taken" }));
    queue.enqueue(job("email_change", { to: "new@example.com", account: a, marker: "link" }));
    await other.query("update users set email = 'new@example.com' where id = $1", [a.id]);
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => [m.email.subject, m.to]),
      [
        ["held", "held@example.com"],
        ["notice", "old@example.com"],
        ["taken", "taken@example.com"],
        ["link", "new@example.com"],
      ],
    );
  });

  test("an email change link goes only while its link works", async () => {
    const a = await account();
    queue.enqueue(job("email_change", { to: "new@example.com", account: a, linkLive: false }));
    queue.enqueue(job("email_change", { to: "new@example.com", account: a, linkLive: true, marker: "live" }));
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["live"],
    );
    assert.deepEqual(log.of("email dropped"), [{ kind: "email_change", accountId: a.id, reason: "link_dead" }]);
    assert.equal(await rows(`mail:account:${a.id}`), 1, "the dropped link's charge was rolled back");
  });

  test("nothing waiting for an account goes after it is deleted through another instance", async () => {
    const a = await account();
    const b = await account();
    await holdWorker();
    for (const kind of ["reset", "confirm", "account_exists", "email_change", "address_taken", "password_changed", "password_reset", "email_changed"] as const) {
      queue.enqueue(job(kind, { to: kind === "address_taken" || kind === "email_change" ? "elsewhere@example.com" : a.email, account: a }));
    }
    queue.enqueue(job("password_changed", { to: b.email, account: b, marker: "b" }));
    await other.query("delete from users where id = $1", [a.id]);
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["held", "b"],
    );
    assert.equal(log.of("email dropped").length, 8);
    assert.ok(log.of("email dropped").every((f) => f.reason === "account_gone" && f.accountId === a.id));
    for (const kind of NOTICES) assert.equal(await rows(`notice:${kind}:${a.id}`), 0, `a dropped ${kind} is charged nothing`);
  });

  test("the rule's read locks the account, so a deletion through another instance waits for the send's commit", async () => {
    const a = await account();
    let reached!: () => void;
    let resume!: () => void;
    const atRule = new Promise<void>((resolve) => (reached = resolve));
    const held = new Promise<void>((resolve) => (resume = resolve));
    transport.auto = true;
    queue.enqueue({
      kind: "email_change",
      account: a,
      async prepare(_tx, charge) {
        await charge("email_change", "new@example.com", a.id);
        // The link's check runs after the rule's read, so holding it here holds the transaction with the row read.
        return { kind: "email_change", to: "new@example.com", email: testEmail(ORIGIN), account: a, linkLive: async () => (reached(), await held, true) };
      },
    });
    await atRule;
    let deleted = false;
    const deletion = other.query("delete from users where id = $1", [a.id]).then(() => {
      deleted = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(deleted, false, "the deletion waits for the job's transaction");
    } finally {
      resume();
    }
    await deletion;
    await queue.idle();
    assert.equal(transport.sent.length, 1, "the email committed first, so it goes");
  });

  test("dropAccount takes this process's waiting jobs for an account out at once, and leaves the rest", async () => {
    const a = await account();
    const b = await account();
    await holdWorker();
    queue.enqueue(job("password_changed", { to: a.email, account: a }));
    queue.enqueue(job("reset", { to: a.email, account: a }));
    queue.enqueue(job("password_changed", { to: b.email, account: b, marker: "b" }));
    assert.equal(queue.dropAccount(a.id), 2);
    assert.deepEqual(queue.waiting(), { protected: 1, anonymous: 0 });
    assert.deepEqual(log.of("email dropped"), [
      { kind: "password_changed", accountId: a.id, reason: "account_deleted" },
      { kind: "reset", accountId: a.id, reason: "account_deleted" },
    ]);
    await drain();
    assert.deepEqual(
      transport.sent.map((m) => m.email.subject),
      ["held", "b"],
    );
  });

  test("a change link and the old-address notice queued on one instance send from its worker after an address change on another", async () => {
    const a = await account("old@example.com");
    const elsewhere = new MailQueue({ pool: other, limits: new SlowLimits(other), transport, addressKey, log });
    try {
      await holdWorker();
      elsewhere.enqueue(job("email_change", { to: "new@example.com", account: a, marker: "link" }));
      await transport.started();
      queue.enqueue(job("email_changed", { to: a.email, account: a, marker: "notice" }));
      await pool.query("update users set email = 'new@example.com' where id = $1", [a.id]);
      await drain();
      await elsewhere.idle();
      assert.deepEqual(transport.sent.map((m) => m.email.subject).sort(), ["held", "link", "notice"]);
    } finally {
      await elsewhere.close();
    }
  });
});

describe("the log", () => {
  test("a refused send logs its kind, account and the relay's code, never the relay's text with the address", async () => {
    const a = await account("canary.bree@example.com");
    queue.enqueue(job("password_changed", { to: a.email, account: a }));
    await transport.started();
    transport.release(Object.assign(new Error(`Can't send mail - all recipients were rejected: 550 5.1.1 <${a.email}>: rejected`), { code: "EENVELOPE", responseCode: 550 }));
    await queue.idle();
    assert.deepEqual(log.of("email failed"), [{ kind: "password_changed", accountId: a.id, responseCode: 550 }]);
    assert.equal(log.lines.find((l) => l.msg === "email failed")?.level, "warn");
    assert.ok(!log.text.includes("canary.bree"), log.text);
  });

  test("through the server's logger, a relay's error that quotes the address and the login leaves neither in the log", async () => {
    const capture = new LogCapture();
    const app = Fastify({ logger: loggerOptions({ level: "debug", destination: capture, trustCfConnectingIp: false }) });
    const held = new FakeTransport();
    const logged = new MailQueue({ pool, limits: new SlowLimits(pool), transport: held, addressKey, log: app.log });
    try {
      const a = await account("canary.lark@example.com");
      logged.enqueue(job("password_reset", { to: a.email, account: a }));
      await held.started();
      held.release(Object.assign(new Error(`535 5.7.8 login hoard:canary-smtp-password-0b2f refused for <${a.email}>`), { code: "EAUTH", responseCode: 535 }));
      await logged.idle();
      const failed = capture.entries().find((e) => e.msg === "email failed");
      assert.deepEqual(
        failed && { kind: failed.kind, accountId: failed.accountId, responseCode: failed.responseCode },
        { kind: "password_reset", accountId: a.id, responseCode: 535 },
      );
      for (const canary of ["canary.lark", "canary-smtp-password", "535 5.7.8"]) assert.ok(!capture.text.includes(canary), canary);
    } finally {
      await logged.close();
      await app.close();
    }
  });

  test("no line holds an address or anything an email carries", async () => {
    const a = await account("canary.otter@example.com");
    queue.enqueue(job("reset", { to: a.email, account: a }));
    queue.enqueue(job("signup", { to: "canary.new@example.com" }));
    queue.enqueue(job("confirm", { to: a.email, account: a }));
    await drain();
    assert.equal(transport.sent.length, 3);
    for (const canary of ["canary.", "@example.com", "SMTP settings", ORIGIN]) assert.ok(!log.text.includes(canary), canary);
    assert.deepEqual(
      log.lines.map((l) => l.msg),
      ["email queued", "email queued", "email queued", "email sent", "email sent", "email sent"],
    );
  });
});
