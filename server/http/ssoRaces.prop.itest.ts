import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import type { Account, SensitiveChange, SsoAnswered, SsoFinished } from "#shared/accounts.ts";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { withTx } from "../auth/tx.ts";
import type { OidcProvider } from "../fixtures/oidcProvider.ts";
import { assertUnlogged, call, cookieSet, PASSWORD, startSsoBench, type SsoBench } from "../fixtures/ssoBench.ts";
import { answerTrip, finishTrip, followReturn, linkIdentity, startTrip, type Returned } from "../fixtures/ssoTrips.ts";

/**
 * Single sign-on under everything at once (docs/design/sso.md, section 10,
 * Races). Up to four of these run side by side, then the next four:
 * sign-ins at the provider with and without a new account, links, unlinks,
 * confirmed changes, one proof sent twice, changes by password, the owner's
 * resets, sign-ins by password and sign-outs, in three browsers, for two
 * accounts and three people at the provider, with passwords on or off. Its
 * invariants, checked after each batch:
 *
 * - **A person belongs to one account, and an account has one link**, and
 *   only a link or a new account that answered yes ever made one.
 * - **A sign-in at the provider opens only an account that was linked to
 *   that person** as its batch began, or that this batch linked to them or
 *   made for them.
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
  | { kind: "signIn"; browser: number; person: number; stranger: "new" | "cancel" | "leave" }
  | { kind: "link"; browser: number; person: number; twice: boolean }
  | { kind: "unlink"; browser: number }
  | { kind: "confirm"; browser: number; person: number; change: "password" | "email"; times: 1 | 2 }
  | { kind: "change"; browser: number; change: "password" | "email" }
  | { kind: "reset"; browser: number; account: number }
  | { kind: "signInByPassword"; browser: number; account: number }
  | { kind: "signOut"; browser: number };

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
/** Each account as the run begins: with a password, a link to the person of its own number, or both. */
const start = fc.constantFrom("password" as const, "link" as const, "both" as const);

test("sign-ins, links, unlinks, proofs, changes, resets and sign-outs at once keep each person's one account and each account's way in", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.tuple(start, start), fc.array(fc.array(step, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 8 }), async (passwordLogin, starts, batches) => {
      const { app } = await bench.server({ autoCreate: true, passwordLogin });
      // The runs share the server-wide budgets, which are no part of this.
      await bench.owner.query("delete from rate_events");
      const world = await World.of(app, passwordLogin, starts);
      for (const batch of batches) {
        const waysIn = await world.waysIn();
        world.reset.clear();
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
  /** What this batch's sign-ins at the provider opened. */
  #opened: Pair[] = [];
  /** Accounts a reset of this batch took over. */
  readonly reset = new Set<string>();

  static async of(app: FastifyInstance, passwordLogin: boolean, starts: readonly ("password" | "link" | "both")[]): Promise<World> {
    const people = Array.from({ length: PEOPLE }, () => bench.someoneNew());
    const accounts = [];
    for (const begin of starts) accounts.push(await bench.member({ password: begin !== "link" }));
    const world = new World(app, passwordLogin, people, accounts, [await bench.device(accounts[0]!), await bench.device(accounts[0]!), await bench.device(accounts[1]!)]);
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
        return this.#signIn(one.browser, this.#people[one.person]!, one.stranger);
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
      case "unlink":
        ok(await call(this.#app, "DELETE", "/api/account/sso", { session, body: { password: PASSWORD } }));
        return;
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
        this.#keep(one.browser, res);
        return;
      }
      case "signInByPassword": {
        const { rows } = await bench.owner.query<{ email: string }>("select email from users where id = $1", [this.#accounts[one.account]!.id]);
        this.#keep(one.browser, ok(await call(this.#app, "POST", "/api/sign-in", { session, body: { email: rows[0]!.email, password: PASSWORD } })));
        return;
      }
      case "signOut":
        ok(await call(this.#app, "DELETE", "/api/session", { session }));
        this.#sessions[one.browser] = undefined;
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

  async #signIn(browser: number, person: OidcProvider["person"], stranger: "new" | "cancel" | "leave"): Promise<void> {
    const session = this.#sessions[browser];
    const from = session === undefined ? {} : { session };
    const trip = (await this.#trip(undefined, { kind: "sign_in" }, person))!;
    const finished = ok(await finishTrip(this.#app, trip, from));
    const { kind } = finished.json<SsoFinished>();
    if (kind === "sign_in") return this.#signedIn(browser, person, finished);
    assert.equal(kind, "ask_new");
    if (stranger === "leave") return;
    const answered = ok(await answerTrip(this.#app, trip, stranger === "new" ? { answer: "new", displayName: this.#names[this.#people.indexOf(person)] } : { answer: "cancel" }, from));
    // A new account, or one another step linked to them since the finish.
    if (answered.statusCode === 200) this.#signedIn(browser, person, answered);
  }

  #signedIn(browser: number, person: OidcProvider["person"], res: LightMyRequestResponse): void {
    // Judged once the batch is over, since what another step linked or made may be used before that step's own answer is read.
    this.#opened.push({ sub: person.sub, id: res.json<{ account: Account }>().account.id });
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
    const expected = [...this.#links, ...this.#linked, ...made.map(({ id, name }) => ({ sub: this.#people[this.#names.indexOf(name)]!.sub, id }))];
    const among = (one: Pair) => expected.some(({ sub, id }) => sub === one.sub && id === one.id);
    for (const one of this.#opened) assert.ok(among(one), "a sign-in opened an account that person was not linked to");
    for (const one of links) assert.ok(among(one), "a link nobody said yes to");
    for (const { id } of made) this.#known.add(id);
    [this.#links, this.#linked, this.#opened] = [links, [], []];
  }
}

/** Any answer but a fault of the server's, which a lock taken out of order or a key met unprepared would be. */
function ok(res: LightMyRequestResponse): LightMyRequestResponse {
  assert.ok(res.statusCode < 500, `${res.statusCode} ${res.body}`);
  return res;
}
