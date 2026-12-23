import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { sha256 } from "#core/server/tokens.ts";
import type { Account, SensitiveChange, SsoFinished } from "#shared/accounts.ts";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { withTx } from "../auth/tx.ts";
import type { OidcProvider } from "../fixtures/oidcProvider.ts";
import { assertUnlogged, call, cookieSet, PASSWORD, startSsoBench, type SsoBench } from "../fixtures/ssoBench.ts";
import { answerTrip, finishTrip, followReturn, linkIdentity, startTrip, type Returned } from "../fixtures/ssoTrips.ts";

/**
 * Single sign-on under everything at once (docs/design/sso.md, section 10,
 * Races). Up to four of these run side by side, then the next four, and one
 * batch in three is a pair chosen to meet: sign-ins at the provider with
 * and without a new account, links, unlinks, confirmed changes, one proof
 * sent twice, changes by password, the owner's resets, sign-ins by password
 * and sign-outs, in three browsers, for two accounts and three people at
 * the provider, with passwords on or off. Its invariants, checked after
 * each batch:
 *
 * - **A person belongs to one account, and an account has one link**, and
 *   only a link or a new account that answered yes ever made one.
 * - **A sign-in at the provider opens only an account that was linked to
 *   that person** as its batch began, or that this batch linked to them or
 *   made for them. A link that an unlink or a reset took opens nothing for
 *   a sign-in that began after it was gone.
 * - **An account made for a person is linked to them**, as its batch ends.
 * - **An unlink or a reset ends the sessions from before it**, all but the
 *   one that asked for the unlink.
 * - **A sign-out leaves its browser no session of the trip it was on**,
 *   whether it comes before the finish, while the provider answers, or after
 *   the session was made.
 * - **Nobody loses the only way in**, but by a reset, which with passwords
 *   off signs its browser in instead.
 * - **A proof makes one change.**
 * - **Nothing answers 500**, no matter which locks meet, and no code, token
 *   or name reaches the log.
 */

const { seed, runs } = runSettings(process.env);
const BROWSERS = 3;
const ACCOUNTS = 2;
const PEOPLE = 3;
/** The account each browser is signed in to as a run begins, and so the person that account may be linked to. */
const holderOf = (browser: number): number => (browser < 2 ? 0 : 1);

let bench: SsoBench;

before(async () => {
  bench = await startSsoBench();
  await bench.server({ autoCreate: true });
  await bench.server({ autoCreate: true, passwordLogin: false });
});

after(async () => {
  await bench?.close();
});

type Step =
  | { kind: "signIn"; browser: number; person: number; stranger: "new" | "cancel" | "leave"; /** Sends its finish once the unlinks beside it have answered. */ afterUnlinks?: true }
  | { kind: "link"; browser: number; person: number; twice: boolean }
  | { kind: "unlink"; browser: number }
  | { kind: "confirm"; browser: number; person: number; change: "password" | "email"; times: 1 | 2 }
  | { kind: "change"; browser: number; change: "password" | "email" }
  | { kind: "reset"; browser: number; account: number }
  | { kind: "signInByPassword"; browser: number; account: number }
  | { kind: "signOut"; browser: number; /** Goes out this many ms after a sign-in at the provider beside it sent its finish. */ afterFinish?: number };

const browser = fc.nat(BROWSERS - 1);
const account = fc.nat(ACCOUNTS - 1);
const person = fc.nat(PEOPLE - 1);
const change = fc.constantFrom("password" as const, "email" as const);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("signIn" as const), browser, person, stranger: fc.constantFrom("new" as const, "cancel" as const, "leave" as const) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("link" as const), browser, person, twice: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("unlink" as const), browser }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("confirm" as const), browser, person, change, times: fc.constantFrom(1 as const, 2 as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("change" as const), browser, change }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("reset" as const), browser, account }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("signInByPassword" as const), browser, account }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("signOut" as const), browser }) },
);
/**
 * Two steps that drawn one by one seldom meet, though each pair has a rule
 * of its own to break: a new account and a link for one person, and an
 * unlink with a sign-in by the person it unlinks, as the run began. That
 * sign-in waits for the unlink, which checks a password first and so would
 * nearly always come second.
 */
const pair: fc.Arbitrary<Step[]> = fc.oneof(
  fc.record({ browser, person }).map(({ browser, person }): Step[] => [
    { kind: "link", browser, person, twice: false },
    { kind: "signIn", browser: (browser + 1) % BROWSERS, person, stranger: "new" },
  ]),
  browser.map((browser): Step[] => [
    { kind: "unlink", browser },
    { kind: "signIn", browser: (browser + 1) % BROWSERS, person: holderOf(browser), stranger: "leave", afterUnlinks: true },
  ]),
);
/** A sign-out in the browser whose sign-in finishes. Drawn apart, it would come long before the finish, which a start and the provider's return precede. */
const leaving = fc
  .record({ browser, person, stranger: fc.constantFrom("new" as const, "leave" as const), afterFinish: fc.nat(60) })
  .map(({ browser, person, stranger, afterFinish }): Step[] => [{ kind: "signIn", browser, person, stranger }, { kind: "signOut", browser, afterFinish }]);
const batch = fc.oneof({ weight: 2, arbitrary: fc.array(step, { minLength: 1, maxLength: 4 }) }, { weight: 1, arbitrary: pair }, { weight: 1, arbitrary: leaving });
/** Each account as the run begins: with a password, a link to the person of its own number, or both. */
const start = fc.constantFrom("password" as const, "link" as const, "both" as const);

test("sign-ins, links, unlinks, proofs, changes, resets and sign-outs at once keep each person's one account and each account's way in", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.tuple(start, start), fc.array(batch, { minLength: 1, maxLength: 8 }), async (passwordLogin, starts, batches) => {
      const { app } = await bench.server({ autoCreate: true, passwordLogin });
      // The runs share the server-wide budgets, which are no part of this.
      await bench.owner.query("delete from rate_events");
      const world = await World.of(app, passwordLogin, starts);
      for (const batch of batches) {
        const waysIn = await world.begin();
        await Promise.all(batch.map((one) => world.run(one)));
        await world.check(waysIn);
      }
    }),
    { seed, numRuns: runs ?? 60 },
  );
  assertUnlogged(bench.log, bench.canaries);
});

/** A person at the provider, and an account here. */
type Pair = { sub: string; id: string };

class World {
  readonly #app: FastifyInstance;
  readonly #passwordLogin: boolean;
  readonly #people: OidcProvider["person"][];
  readonly #accounts: { id: string; email: string }[];
  readonly #sessions: (string | undefined)[];
  /** The name each person gives a new account. No step changes one, so it says whom an account was made for. */
  readonly #names: string[] = Array.from({ length: PEOPLE }, () => `Bree ${randomUUID().slice(0, 8)}`);
  /** Every account of the run, its own and those it made, as the last batch ended. */
  readonly #known: Set<string>;
  /** Who each account was linked to as the last batch ended. */
  #links: Pair[] = [];
  /** What this batch's answers said yes to. */
  #linked: Pair[] = [];
  /** What this batch's sign-ins at the provider opened, and when each sent the request that did. */
  #opened: (Pair & { from: number })[] = [];
  /** The accounts whose link an unlink or a reset of this batch took, when its answer was here, and the token of the one session it spares. */
  #cut: { id: string; at: number; spares: string | null }[] = [];
  /** The unlinks of this batch, each settled once its answer has been read. */
  #unlinks: Promise<void>[] = [];
  /** The trip to sign in each browser was last on, whose cookie its sign-out carries. */
  readonly #trips: (string | undefined)[] = [];
  /** Settled in this batch once each browser's sign-in at the provider sent its finish. */
  #finishing: PromiseWithResolvers<void>[] = [];
  /** The trips whose cookie a sign-out of this batch carried, and each session a trip of it made. */
  #left: string[] = [];
  /** The trips to sign in whose finish was refused, which only a sign-out may do. */
  #refused: string[] = [];
  #madeBy: { trip: string; session: string }[] = [];
  /** Every session of the run's accounts as this batch began. */
  #before: { id: string; account: string; hash: Buffer }[] = [];
  /** Counts up with each request sent and each answer read whose order matters. */
  #now = 0;
  /** Accounts a reset of this batch took over. */
  readonly reset = new Set<string>();

  static async of(app: FastifyInstance, passwordLogin: boolean, starts: readonly ("password" | "link" | "both")[]): Promise<World> {
    const people = Array.from({ length: PEOPLE }, () => bench.someoneNew());
    const accounts: Awaited<ReturnType<typeof bench.member>>[] = [];
    for (const begin of starts) accounts.push(await bench.member({ password: begin !== "link" }));
    const world = new World(app, passwordLogin, people, accounts, await Promise.all(Array.from({ length: BROWSERS }, (_, browser) => bench.device(accounts[holderOf(browser)]!))));
    for (const [i, begin] of starts.entries()) {
      if (begin === "password") continue;
      await linkIdentity(bench.owner, bench.provider, accounts[i]!.id, people[i]!.sub);
      world.#links.push({ sub: people[i]!.sub, id: accounts[i]!.id });
    }
    return world;
  }

  private constructor(app: FastifyInstance, passwordLogin: boolean, people: OidcProvider["person"][], accounts: { id: string; email: string }[], sessions: string[]) {
    this.#app = app;
    this.#passwordLogin = passwordLogin;
    this.#people = people;
    this.#accounts = accounts;
    this.#sessions = sessions;
    this.#known = new Set(accounts.map(({ id }) => id));
  }

  async run(one: Step): Promise<void> {
    const session = this.#sessions[one.browser];
    switch (one.kind) {
      case "signIn":
        return this.#signIn(one.browser, this.#people[one.person]!, one.stranger, one.afterUnlinks);
      case "link": {
        const person = this.#people[one.person]!;
        const trip = await this.#trip(session, { kind: "link", password: PASSWORD }, person);
        if (!trip || ok(await finishTrip(this.#app, trip, { session: session! })).statusCode !== 200) return;
        const id = await this.#accountOf(session);
        const answers = await Promise.all(Array.from({ length: one.twice ? 2 : 1 }, async () => ok(await answerTrip(this.#app, trip, { answer: "link" }, { session: session! }))));
        if (!answers.some((res) => res.statusCode === 200)) return;
        assert.ok(id !== null, "a session that had ended linked an account");
        this.#linked.push({ sub: person.sub, id });
        return;
      }
      case "unlink": {
        const unlinked = this.#unlink(session);
        this.#unlinks.push(unlinked);
        return unlinked;
      }
      case "confirm": {
        const trip = await this.#trip(session, { kind: "confirm", change: one.change }, this.#people[one.person]!);
        if (!trip) return;
        const proof = cookieSet(ok(await finishTrip(this.#app, trip, { session: session! })), "hoard-sso-proof");
        if (proof === undefined) return;
        bench.canaries.push(proof);
        const made = await Promise.all(Array.from({ length: one.times }, () => this.#change(one.browser, session, one.change, { "hoard-sso-proof": proof })));
        assert.ok(made.filter(Boolean).length <= 1, "a proof makes one change");
        assert.equal(await this.#change(one.browser, session, one.change, { "hoard-sso-proof": proof }) && made.some(Boolean), false, "and never another after it");
        return;
      }
      case "change":
        await this.#change(one.browser, session, one.change, {}, PASSWORD);
        return;
      case "reset": {
        const { id } = this.#accounts[one.account]!;
        const { token } = (await withTx(bench.pool, (tx) => mintResetLink(tx, id, 30, { byOwner: true })))!;
        bench.canaries.push(token);
        const res = ok(await call(this.#app, "POST", "/api/password/reset", { session, body: { token, password: PASSWORD } }));
        if (res.statusCode >= 300) return;
        this.reset.add(id);
        this.#cut.push({ id, at: ++this.#now, spares: null });
        this.#keep(one.browser, res);
        return;
      }
      case "signInByPassword": {
        const { rows } = await bench.owner.query<{ email: string }>("select email from users where id = $1", [this.#accounts[one.account]!.id]);
        this.#keep(one.browser, ok(await call(this.#app, "POST", "/api/sign-in", { session, body: { email: rows[0]!.email, password: PASSWORD } })));
        return;
      }
      case "signOut": {
        // The cookie from before the finish, whose answer may reach the browser only after the sign-out.
        const held = this.#sessions[one.browser];
        if (one.afterFinish !== undefined) {
          await this.#finishing[one.browser]!.promise;
          await sleep(one.afterFinish);
        }
        const trip = this.#trips[one.browser];
        ok(await call(this.#app, "DELETE", "/api/session", { session: held, ...(trip === undefined ? {} : { cookies: { "hoard-sso": trip } }) }));
        if (trip !== undefined) this.#left.push(trip);
        [this.#sessions[one.browser], this.#trips[one.browser]] = [undefined, undefined];
      }
    }
  }

  /** A trip as far as the page, as this person at the provider, or null when the start refused. */
  async #trip(session: string | undefined, body: unknown, person: OidcProvider["person"]): Promise<{ token: string; returned: Returned } | null> {
    const started = ok(await startTrip(this.#app, session === undefined ? {} : { session }, body));
    if (started.statusCode !== 200) return null;
    // Set and used in one turn, since other trips go on beside this one.
    bench.provider.person = person;
    const back = bench.provider.authorize(started.json<{ url: string }>().url);
    const [token, returned] = [cookieSet(started, "hoard-sso")!, await followReturn(this.#app, back)];
    bench.canaries.push(token, returned.code ?? "");
    return { token, returned };
  }

  async #unlink(session: string | undefined): Promise<void> {
    const res = ok(await call(this.#app, "DELETE", "/api/account/sso", { session, body: { password: PASSWORD } }));
    const id = this.#before.find(({ hash }) => session !== undefined && hash.equals(sha256(session)))?.account;
    // One that found no link changes nothing and answers the same. A link from before the batch was there to take, since whatever else took it ended this session too.
    if (res.statusCode === 204 && session !== undefined && this.#links.some((link) => link.id === id)) this.#cut.push({ id: id!, at: ++this.#now, spares: session });
  }

  async #signIn(browser: number, person: OidcProvider["person"], stranger: "new" | "cancel" | "leave", afterUnlinks = false): Promise<void> {
    const session = this.#sessions[browser];
    const from = session === undefined ? {} : { session };
    const trip = (await this.#trip(undefined, { kind: "sign_in" }, person))!;
    this.#trips[browser] = trip.token;
    if (afterUnlinks) await Promise.all(this.#unlinks);
    this.#finishing[browser]!.resolve();
    const finishing = ++this.#now;
    const finished = ok(await finishTrip(this.#app, trip, from));
    const { kind } = finished.json<SsoFinished>();
    if (kind === "sign_in") return this.#signedIn(browser, person, finished, finishing, trip.token);
    if (finished.statusCode !== 200) return void this.#refused.push(trip.token);
    assert.equal(kind, "ask_new");
    if (stranger === "leave") return;
    const answering = ++this.#now;
    const answered = ok(await answerTrip(this.#app, trip, stranger === "new" ? { answer: "new", displayName: this.#names[this.#people.indexOf(person)] } : { answer: "cancel" }, from));
    // A new account, or one another step linked to them since the finish.
    if (answered.statusCode === 200) this.#signedIn(browser, person, answered, answering, trip.token);
  }

  #signedIn(browser: number, person: OidcProvider["person"], res: LightMyRequestResponse, from: number, trip: string): void {
    const session = cookieSet(res);
    if (session !== undefined) this.#madeBy.push({ trip, session });
    // Judged once the batch is over, since what another step linked or made may be used before that step's own answer is read.
    this.#opened.push({ sub: person.sub, id: res.json<{ account: Account }>().account.id, from });
    this.#keep(browser, res);
  }

  async #change(browser: number, session: string | undefined, change: Exclude<SensitiveChange, "delete">, cookies: Record<string, string>, password?: string): Promise<boolean> {
    const body = change === "password" ? { newPassword: PASSWORD } : { email: `canary-${randomUUID().slice(0, 8)}@example.com` };
    const res = ok(await call(this.#app, "POST", `/api/account/${change}`, { session, cookies, body: { ...body, ...(password === undefined ? {} : { password }) } }));
    if (change === "password") this.#keep(browser, res);
    return res.statusCode === 200;
  }

  #keep(browser: number, res: LightMyRequestResponse): void {
    const session = cookieSet(res);
    if (res.statusCode < 300 && session) {
      bench.canaries.push(session);
      this.#sessions[browser] = session;
    }
  }

  async #accountOf(session: string | undefined): Promise<string | null> {
    const res = await call(this.#app, "GET", "/api/account", { session });
    return res.statusCode === 200 ? res.json<{ account: Account }>().account.id : null;
  }

  /** The accounts that can sign in now, each of the run's own and each it made. */
  async waysIn(): Promise<Set<string>> {
    const { rows } = await bench.owner.query<{ id: string }>(
      `select u.id from users u where u.id = any($1) and ((u.password_hash is not null and $2)
         or exists (select 1 from sso_identities i where i.user_id = u.id and i.issuer = $3))`,
      [[...this.#known], this.#passwordLogin, bench.provider.issuer],
    );
    return new Set(rows.map((r) => r.id));
  }

  /** The accounts that can sign in as a batch begins, which it also takes its other bearings from. */
  async begin(): Promise<Set<string>> {
    this.reset.clear();
    [this.#linked, this.#opened, this.#cut, this.#unlinks, this.#left, this.#refused, this.#madeBy] = [[], [], [], [], [], [], []];
    this.#finishing = Array.from({ length: BROWSERS }, () => Promise.withResolvers<void>());
    this.#before = (await bench.owner.query<{ id: string; account: string; hash: Buffer }>("select id, user_id as account, token_hash as hash from auth_sessions where user_id = any($1)", [[...this.#known]])).rows;
    return this.waysIn();
  }

  async check(before: Set<string>): Promise<void> {
    const now = await this.waysIn();
    for (const id of before) {
      if (now.has(id)) continue;
      assert.ok(!this.#passwordLogin && this.reset.has(id), "an account lost its only way in");
      const { rows } = await bench.owner.query<{ has: boolean }>("select password_hash is not null as has from users where id = $1", [id]);
      assert.equal(rows[0]?.has, true, "a reset leaves a password, which the link card takes");
    }
    const { rows: links } = await bench.owner.query<Pair>("select subject as sub, user_id as id from sso_identities where subject = any($1)", [this.#people.map(({ sub }) => sub)]);
    assert.equal(new Set(links.map((l) => l.sub)).size, links.length);
    assert.equal(new Set(links.map((l) => l.id)).size, links.length);

    const { rows: made } = await bench.owner.query<{ id: string; name: string }>("select id, display_name as name from users where display_name = any($1) and not (id = any($2))", [this.#names, [...this.#known]]);
    const madeFor = made.map(({ id, name }) => ({ sub: this.#people[this.#names.indexOf(name)]!.sub, id }));
    const among = (pairs: Pair[], one: Pair) => pairs.some(({ sub, id }) => sub === one.sub && id === one.id);
    /** Whether the person may be linked to the account at `when`, by an order the batch can have run in. */
    const right = (one: Pair, when: number) => among([...this.#linked, ...madeFor], one) || (among(this.#links, one) && !this.#cut.some(({ id, at }) => id === one.id && at < when));
    for (const one of this.#opened) assert.ok(right(one, one.from), "a sign-in opened an account that person was not linked to");
    for (const one of links) assert.ok(right(one, Infinity), "a link nobody said yes to, or that was taken");
    for (const one of madeFor) assert.ok(among(links, one), "an account was made and left with no link to its person");

    const { rows: alive } = await bench.owner.query<{ id: string }>("select id from auth_sessions where id = any($1)", [this.#before.map(({ id }) => id)]);
    for (const { id, spares } of this.#cut) {
      const ended = this.#before.filter(({ account, hash }) => account === id && !(spares !== null && hash.equals(sha256(spares))));
      assert.ok(!ended.some((session) => alive.some((row) => row.id === session.id)), "a session from before an unlink or a reset outlived it");
    }
    for (const trip of this.#refused) assert.ok(this.#left.includes(trip), "a finish was refused with no sign-out in its browser");
    for (const { trip, session } of this.#madeBy) {
      if (this.#left.includes(trip)) assert.equal(await bench.lives(session), false, "a session of the trip a sign-out ended outlived it");
    }
    for (const { id } of made) this.#known.add(id);
    this.#links = links;
  }
}

/** Any answer but a fault of the server's, which a lock taken out of order or a key met unprepared would be. */
function ok(res: LightMyRequestResponse): LightMyRequestResponse {
  assert.ok(res.statusCode < 500, `${res.statusCode} ${res.body}`);
  return res;
}
