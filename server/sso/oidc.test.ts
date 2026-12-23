import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { KEYS, OidcProvider, type AgeRule, type Lies, type SigningAlg } from "../fixtures/oidcProvider.ts";
import { OidcClient, OidcRefused, sameText, type Fresh, type OidcReason, type ProviderReturn, type SignedIn, type TripSecrets } from "./oidc.ts";

/**
 * The protocol against the tests' own provider (server/fixtures/oidcProvider.ts):
 * a trip that goes well in every form a provider gives it, and each check of
 * docs/design/sso.md, section 5, against a provider that gets that one thing
 * wrong. server/sso/oidc.prop.test.ts changes one part of a good answer at random.
 */

const ISSUER = "https://auth.example.com";
const REDIRECT = "https://hoard.example.com/api/sso/callback";
const SECRETS: TripSecrets = { state: "s".repeat(43), nonce: "n".repeat(43), verifier: "v".repeat(43) };
const START = Date.UTC(2026, 11, 23, 12);

type Rig = { provider: OidcProvider; client: OidcClient; clock: { now: number } };

function rig(change: (provider: OidcProvider) => void = () => undefined): Rig {
  const clock = { now: START };
  const provider = new OidcProvider(ISSUER, () => clock.now);
  change(provider);
  const client = new OidcClient({ issuer: provider.issuer, clientId: provider.clientId, clientSecret: provider.clientSecret, redirectUri: REDIRECT }, provider.way, () => clock.now);
  return { provider, client, clock };
}

function returnedBy(address: string): ProviderReturn {
  const back = new URL(address).searchParams;
  return { code: back.get("code") ?? undefined, iss: back.get("iss") ?? undefined, error: back.get("error") ?? undefined };
}

type Trip = { fresh?: Fresh; cancel?: boolean; secrets?: TripSecrets; back?: (answer: ProviderReturn) => ProviderReturn };

/** One whole trip: the address, the person's answer there, and the exchange. */
async function trip({ client, provider, clock }: Rig, opts: Trip = {}): Promise<SignedIn> {
  const since = clock.now;
  const address = await client.authorizationUrl(SECRETS, opts.fresh === undefined ? {} : { fresh: opts.fresh });
  const answer = returnedBy(provider.authorize(address, { cancel: opts.cancel === true }));
  return client.finish(opts.back?.(answer) ?? answer, opts.secrets ?? SECRETS, opts.fresh === "proven" ? { freshSince: since } : {});
}

async function refusal(work: Promise<unknown>): Promise<OidcReason | "nothing"> {
  try {
    await work;
    return "nothing";
  } catch (err) {
    if (err instanceof OidcRefused) return err.reason;
    throw err;
  }
}

const seconds = (ms: number): number => Math.floor(ms / 1_000);

describe("the protocol file", () => {
  test("imports nothing but node:crypto, so raccoon-core can take it as it is", () => {
    const source = readFileSync(new URL("./oidc.ts", import.meta.url), "utf8");
    assert.deepEqual([...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]), ["node:crypto"]);
  });
});

describe("a trip that goes well", () => {
  test("asks for a code with PKCE S256, state and nonce, and says who signed in by issuer and sub", async () => {
    const r = rig();
    const address = new URL(await r.client.authorizationUrl(SECRETS));
    assert.equal(address.origin + address.pathname, `${ISSUER}/authorize`);
    const asked = Object.fromEntries(address.searchParams);
    assert.deepEqual(asked, {
      response_type: "code",
      client_id: "hoard",
      redirect_uri: REDIRECT,
      scope: "openid profile email",
      state: SECRETS.state,
      nonce: SECRETS.nonce,
      // The verifier's S256, made with openssl.
      code_challenge: "7w_YNF9DSfIdPf_pRjSq646_kPr-2-o9NAl16JGghdM",
      code_challenge_method: "S256",
    });
    const who = await trip(r);
    assert.equal(who.issuer, ISSUER);
    assert.equal(who.subject, "person-1");
    assert.deepEqual(await who.profile(), { name: "Bree Tealeaf", preferredUsername: "bree", email: "bree@example.com", emailVerified: true });
    assert.deepEqual(r.provider.requests, ["/.well-known/openid-configuration", "/token", "/jwks"], "discovery once, and no userinfo when the token says it all");
  });

  for (const alg of ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"] as SigningAlg[]) {
    test(`takes an ID token signed with ${alg}, and none whose signature is another key's`, async () => {
      assert.equal((await trip(rig((p) => (p.alg = alg)))).subject, "person-1");
      const flipped = (jwt: string) => {
        const [head = "", body = "", signature = ""] = jwt.split(".");
        const bytes = Buffer.from(signature, "base64url");
        bytes[8]! ^= 1;
        return `${head}.${body}.${bytes.toString("base64url")}`;
      };
      assert.equal(await refusal(trip(rig((p) => Object.assign(p, { alg, lies: { token: flipped } })))), "bad_signature");
    });
  }

  test("proves the client the way the provider says, and with PKCE alone when it has no secret", async () => {
    for (const clientAuth of ["client_secret_basic", "client_secret_post"] as const) assert.equal((await trip(rig((p) => (p.clientAuth = clientAuth)))).subject, "person-1", clientAuth);
    assert.equal((await trip(rig((p) => Object.assign(p, { clientAuth: "none", clientSecret: null })))).subject, "person-1");
    // A document that names no way means client_secret_basic, and one that offers both gets it too.
    assert.equal((await trip(rig((p) => (p.lies = { discovery: { token_endpoint_auth_methods_supported: undefined } })))).subject, "person-1");
    assert.equal((await trip(rig((p) => (p.lies = { discovery: { token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"] } })))).subject, "person-1");
    assert.equal(await refusal(trip(rig((p) => (p.lies = { discovery: { token_endpoint_auth_methods_supported: ["private_key_jwt"] } })))), "no_client_auth");
  });

  test("an issuer that ends its own name in a slash keeps it everywhere but in discovery's address", async () => {
    const r = rig((p) => (p.slash = "/"));
    assert.equal((await trip(r)).issuer, `${ISSUER}/`);
    assert.equal(r.provider.requests[0], "/.well-known/openid-configuration");
  });

  test("an issuer spelled in another way than the provider's is refused, saying how the provider spells it", async () => {
    for (const [slash, spelled] of [["/", ISSUER], ["", `${ISSUER}/`]] as const) {
      const provider = new OidcProvider(ISSUER, () => START);
      provider.slash = slash;
      const client = new OidcClient({ issuer: spelled, clientId: "hoard", clientSecret: null, redirectUri: REDIRECT }, provider.way, () => START);
      await assert.rejects(client.authorizationUrl(SECRETS), (err: unknown) => err instanceof OidcRefused && err.reason === "wrong_discovery_issuer" && err.providerIssuer === ISSUER + slash);
    }
    for (const issuer of [undefined, 7, "a text with spaces", `https://${"a".repeat(600)}`, "https://auth.example.com/\nforged line"]) {
      const { client } = rig((p) => (p.lies = { discovery: { issuer } }));
      await assert.rejects(client.authorizationUrl(SECRETS), (err: unknown) => err instanceof OidcRefused && err.reason === "wrong_discovery_issuer" && err.providerIssuer === null, String(issuer));
    }
  });

  test("takes the names and the address from userinfo when the ID token has none, and never one source's word for the other's address", async () => {
    const userinfo = rig((p) => (p.namesFromUserinfo = true));
    assert.deepEqual(await (await trip(userinfo)).profile(), { name: "Bree Tealeaf", preferredUsername: "bree", email: "bree@example.com", emailVerified: true });
    assert.equal(userinfo.provider.requests.at(-1), "/userinfo");

    const profile = async (lies: Lies) => (await trip(rig((p) => (p.lies = lies)))).profile();
    const crossed = await profile({ claims: { email: "victim@example.com", email_verified: undefined }, userinfo: { email: undefined, email_verified: true } });
    assert.deepEqual([crossed.email, crossed.emailVerified], ["victim@example.com", false]);
    const second = await profile({ claims: { email: "victim@example.com", email_verified: false }, userinfo: { email: "bree@example.com", email_verified: true } });
    assert.deepEqual([second.email, second.emailVerified], ["bree@example.com", true], "the address its own source verifies");
    assert.equal((await profile({ claims: { email_verified: "true" } })).emailVerified, true, "some providers write the flag as a text");
    for (const flag of ["false", 1, "yes", null, {}]) assert.equal((await profile({ claims: { email_verified: flag }, userinfo: { email_verified: flag } })).emailVerified, false, JSON.stringify(flag));

    assert.equal(await refusal(profile({ claims: { email: undefined }, userinfo: { sub: "person-2" } })), "wrong_userinfo");
    const signedJwt = rig((p) => (p.namesFromUserinfo = true));
    const who = await trip(signedJwt);
    signedJwt.provider.fetch = async () => ({ status: 200, text: "eyJhbGciOiJSUzI1NiJ9.e30.sig" });
    assert.deepEqual(await who.profile(), { name: null, preferredUsername: null, email: null, emailVerified: false });
  });
});

describe("a fresh sign-in", () => {
  test("to prove one, asks with max_age=60 and for its time by name, and takes one from a minute before the trip to a minute ahead of the clock", async () => {
    // As Google does, this provider gives the time only to a client that asks for it by name.
    const r = rig((p) => (p.authTimeByName = true));
    const { searchParams } = new URL(await r.client.authorizationUrl(SECRETS, { fresh: "proven" }));
    assert.equal(searchParams.get("max_age"), "60");
    assert.deepEqual(JSON.parse(searchParams.get("claims") ?? ""), { id_token: { auth_time: { essential: true } } });
    assert.equal((await trip(r, { fresh: "proven" })).subject, "person-1");
    const at = (auth_time: unknown) => refusal(trip(rig((p) => (p.lies = { claims: { auth_time } })), { fresh: "proven" }));
    assert.equal(await at(seconds(START) - 60), "nothing");
    assert.equal(await at(seconds(START) - 61), "stale_auth_time");
    assert.equal(await at(seconds(START) + 60), "nothing");
    assert.equal(await at(seconds(START) + 61), "future_auth_time");
  });

  test("passes at every provider that counts the age its own way, also for a person who takes 70 seconds over a second factor and 70 over consent", async () => {
    for (const ageRule of ["once", "to_request", "to_present"] satisfies AgeRule[]) {
      const r = rig((p) => {
        p.ageRule = ageRule;
        p.takes = { factor: 70, consent: 70 };
      });
      const address = await r.client.authorizationUrl(SECRETS, { fresh: "proven" });
      const answer = returnedBy(r.provider.authorize(address));
      r.clock.now += 140_000;
      assert.equal(await refusal(r.client.finish(answer, SECRETS, { freshSince: START })), "nothing", ageRule);
      assert.equal(r.provider.signedInAt, seconds(START) + 70, `${ageRule}: one new sign-in`);
    }
    // What 0 would do, so nobody goes back to it.
    const zero = async (ageRule: AgeRule) => {
      const r = rig((p) => (p.ageRule = ageRule));
      const address = new URL(await r.client.authorizationUrl(SECRETS, { fresh: "proven" }));
      address.searchParams.set("max_age", "0");
      const answer = returnedBy(r.provider.authorize(address.href));
      return refusal(r.client.finish(answer, SECRETS, { freshSince: START }));
    };
    await assert.rejects(zero("to_request"), /without end/);
    assert.equal(await zero("to_present"), "stale_auth_time");
  });

  test("takes the provider's session as it is when that is under a minute old", async () => {
    const r = rig((p) => (p.signedInAt = seconds(START) - 59));
    assert.equal(await refusal(trip(r, { fresh: "proven" })), "nothing");
    assert.equal(r.provider.signedInAt, seconds(START) - 59);
  });

  test("refuses the session the provider already had, and an ID token that does not say when", async () => {
    assert.equal(await refusal(trip(rig((p) => (p.ageRule = "ignored")), { fresh: "proven" })), "stale_auth_time");
    for (const auth_time of [undefined, null, String(seconds(START)), Number.NaN]) {
      assert.equal(await refusal(trip(rig((p) => (p.lies = { claims: { auth_time } })), { fresh: "proven" })), "no_auth_time", String(auth_time));
    }
  });

  test("asked for alone, is a request the provider may ignore, and a trip that wants none does not ask", async () => {
    const { searchParams } = new URL(await rig().client.authorizationUrl(SECRETS, { fresh: "asked" }));
    assert.deepEqual([searchParams.get("max_age"), searchParams.get("claims")], ["60", null]);
    assert.equal(await refusal(trip(rig((p) => (p.ageRule = "ignored")), { fresh: "asked" })), "nothing");
    assert.equal(await refusal(trip(rig((p) => (p.lies = { claims: { auth_time: "soon" } })), { fresh: "asked" })), "nothing");
    const plain = new URL(await rig().client.authorizationUrl(SECRETS)).searchParams;
    assert.deepEqual([plain.get("max_age"), plain.get("claims"), plain.get("prompt")], [null, null, null]);
  });

  test("a trip for another account asks for a choice of them", async () => {
    const { searchParams } = new URL(await rig().client.authorizationUrl(SECRETS, { fresh: "asked", choose: true }));
    assert.deepEqual([searchParams.get("prompt"), searchParams.get("max_age")], ["select_account", "60"]);
  });
});

describe("endpoints at other hosts", () => {
  test("names every host the way would not ask at once, before it asks any, and never the page's own", async () => {
    const r = rig((p) => {
      for (const host of ["token.example.com", "keys.example.com", "people.example.com", "pages.example.com"]) p.refused.add(host);
      const userinfo_endpoint = "https://people.example.com/userinfo";
      p.lies = { discovery: { authorization_endpoint: "https://pages.example.com/authorize", token_endpoint: "https://token.example.com/token", jwks_uri: "https://keys.example.com/jwks", userinfo_endpoint } };
    });
    await assert.rejects(r.client.authorizationUrl(SECRETS), (err: unknown) => err instanceof OidcRefused && err.reason === "endpoint_refused" && err.hosts.join() === "token.example.com,keys.example.com,people.example.com");
    r.provider.refused.clear();
    r.provider.refused.add("pages.example.com");
    assert.equal(new URL(await r.client.authorizationUrl(SECRETS)).host, "pages.example.com");
  });
});

describe("a provider's lies", () => {
  const now = seconds(START);
  const long = "x".repeat(256);
  const CASES: [string, Lies, OidcReason][] = [
    ["discovery that names another issuer", { discovery: { issuer: "https://evil.example.com" } }, "wrong_discovery_issuer"],
    ["discovery with no issuer", { discovery: { issuer: undefined } }, "wrong_discovery_issuer"],
    ["discovery with no token endpoint", { discovery: { token_endpoint: undefined } }, "bad_discovery"],
    ["a token endpoint over plain http", { discovery: { token_endpoint: "http://auth.example.com/token" } }, "bad_discovery"],
    ["an authorization endpoint that is a script", { discovery: { authorization_endpoint: "javascript:alert(1)" } }, "bad_discovery"],
    ["an endpoint with credentials", { discovery: { jwks_uri: "https://a:b@auth.example.com/jwks" } }, "bad_discovery"],
    ["PKCE without S256", { discovery: { code_challenge_methods_supported: ["plain"] } }, "no_pkce"],
    ["a return from another issuer", { returned: { iss: "https://evil.example.com" } }, "wrong_return_issuer"],
    ["a return that leaves out the issuer it promises", { returned: { iss: undefined } }, "wrong_return_issuer"],
    ["a return with no code", { returned: { code: undefined } }, "no_code"],
    ["another error in the return", { returned: { error: "server_error" } }, "provider_error"],
    ["a token endpoint that refuses", { tokenAnswer: { status: 400, text: '{"error":"invalid_grant"}' } }, "code_refused"],
    ["a token endpoint that answers no JSON", { tokenAnswer: { status: 200, text: "<html>" } }, "code_refused"],
    ["a token endpoint that answers a list", { tokenAnswer: { status: 200, text: "[]" } }, "code_refused"],
    ["no ID token", { tokenAnswer: { status: 200, text: '{"access_token":"x"}' } }, "no_id_token"],
    ["an ID token that is no JWT", { token: () => "abc" }, "bad_id_token"],
    ["an ID token with a part that is not base64url", { token: (jwt) => `${jwt}=` }, "bad_id_token"],
    ["a header that is no JSON", { token: (jwt) => `YWJj.${jwt.split(".").slice(1).join(".")}` }, "bad_id_token"],
    ["alg none", { header: { alg: "none" } }, "bad_algorithm"],
    ["an HMAC with the client's secret", { header: { alg: "HS256" } }, "bad_algorithm"],
    ["an algorithm named like an object's own property", { header: { alg: "constructor" } }, "bad_algorithm"],
    ["a critical extension", { header: { crit: ["b64"], b64: false } }, "bad_algorithm"],
    ["a signature by a key never published", { key: "stranger" }, "bad_signature"],
    ["a key ID never published", { header: { kid: "unknown" } }, "no_key"],
    ["a key ID of another type's key", { header: { kid: "p256" } }, "no_key"],
    ["no key ID while several keys are published", { header: { kid: undefined }, jwks: { keys: [published("rsa"), { ...published("stranger"), kid: "b" }] } }, "no_key"],
    ["a key for encryption", { jwks: { keys: [{ ...published("rsa"), use: "enc" }] } }, "no_key"],
    ["a key for another algorithm", { jwks: { keys: [{ ...published("rsa"), alg: "RS512" }] } }, "no_key"],
    ["a key that may not verify", { jwks: { keys: [{ ...published("rsa"), key_ops: ["encrypt"] }] } }, "no_key"],
    ["a key too short", { jwks: { keys: [{ ...published("weak"), kid: "rsa" }] }, key: "weak" }, "bad_keys"],
    ["a key that is none", { jwks: { keys: [{ kty: "RSA", kid: "rsa", n: 1, e: "AQAB" }] } }, "bad_keys"],
    ["keys that are no list", { jwks: { keys: "none" } }, "bad_keys"],
    ["another issuer's token", { claims: { iss: "https://evil.example.com" } }, "wrong_issuer"],
    ["the issuer with a slash discovery does not have", { claims: { iss: `${ISSUER}/` } }, "wrong_issuer"],
    ["another client's token", { claims: { aud: "other" } }, "wrong_audience"],
    ["a token with no audience", { claims: { aud: undefined } }, "wrong_audience"],
    ["a token for two clients that does not say who asked", { claims: { aud: ["hoard", "other"] } }, "wrong_audience"],
    ["a token another client asked for", { claims: { aud: ["hoard", "other"], azp: "other" } }, "wrong_audience"],
    ["a token for this client alone that another asked for", { claims: { azp: "other" } }, "wrong_audience"],
    ["an expired token", { claims: { exp: now - 60 } }, "token_expired"],
    ["a token with no expiry", { claims: { exp: undefined } }, "bad_id_token"],
    ["an expiry that is a text", { claims: { exp: String(now + 300) } }, "bad_id_token"],
    ["a token issued in the future", { claims: { iat: now + 61 } }, "token_in_future"],
    ["a token with no time of issue", { claims: { iat: undefined } }, "bad_id_token"],
    ["a token not valid yet", { claims: { nbf: now + 61 } }, "token_in_future"],
    ["another trip's nonce", { claims: { nonce: "m".repeat(43) } }, "wrong_nonce"],
    ["no nonce", { claims: { nonce: undefined } }, "wrong_nonce"],
    ["no sub", { claims: { sub: undefined } }, "bad_subject"],
    ["an empty sub", { claims: { sub: "" } }, "bad_subject"],
    ["a sub that is a number", { claims: { sub: 7 } }, "bad_subject"],
    ["a sub too long", { claims: { sub: long } }, "bad_subject"],
    ["a sub the database cannot hold", { claims: { sub: "a\u0000b" } }, "bad_subject"],
    ["a sub with a line break", { claims: { sub: "a\nb" } }, "bad_subject"],
    ["a sub with half a character", { claims: { sub: "a\ud800" } }, "bad_subject"],
  ];
  function published(name: keyof typeof KEYS): Record<string, unknown> {
    return { ...KEYS[name].publicKey.export({ format: "jwk" }), kid: name };
  }

  for (const [what, lies, reason] of CASES) {
    test(`${what}: ${reason}`, async () => {
      assert.equal(await refusal(trip(rig((p) => (p.lies = lies)))), reason);
    });
  }

  test("a good signature by a published key of another curve than the algorithm's: no_key", async () => {
    assert.equal(await refusal(trip(rig((p) => Object.assign(p, { alg: "ES256", lies: { header: { kid: "p384" }, key: "p384" } })))), "no_key");
  });

  test("each boundary on the honest side passes", async () => {
    for (const claims of [{ exp: now - 59 }, { iat: now + 60 }, { nbf: now + 60 }, { aud: ["hoard"] }, { aud: ["hoard", "other"], azp: "hoard" }, { sub: "x".repeat(255) }]) {
      assert.equal(await refusal(trip(rig((p) => (p.lies = { claims })))), "nothing", JSON.stringify(claims));
    }
    // A single published key needs no ID, and a provider that never promised to name itself in the return need not.
    assert.equal(await refusal(trip(rig((p) => (p.lies = { header: { kid: undefined }, jwks: { keys: [published("rsa")] } })))), "nothing");
    assert.equal(await refusal(trip(rig((p) => (p.lies = { returned: { iss: undefined }, discovery: { authorization_response_iss_parameter_supported: undefined } })))), "nothing");
  });

  test("a person who says no is cancelled, a code from another trip and one sent twice are refused, and so is a request that fails", async () => {
    assert.equal(await refusal(trip(rig(), { cancel: true })), "cancelled");
    assert.equal(await refusal(trip(rig(), { secrets: { ...SECRETS, verifier: "w".repeat(43) } })), "code_refused");
    const r = rig();
    const answer = returnedBy(r.provider.authorize(await r.client.authorizationUrl(SECRETS)));
    assert.equal(await refusal(r.client.finish(answer, SECRETS)), "nothing");
    assert.equal(await refusal(r.client.finish(answer, SECRETS)), "code_refused");
    const down = new Error("connect ECONNREFUSED");
    const client = new OidcClient({ issuer: ISSUER, clientId: "hoard", clientSecret: null, redirectUri: REDIRECT }, { fetch: () => Promise.reject(down), refusedHost: () => null });
    await assert.rejects(client.authorizationUrl(SECRETS), (err: unknown) => err instanceof OidcRefused && err.reason === "unreachable" && err.cause === down);
  });
});

describe("what is kept", () => {
  const discovery = "/.well-known/openid-configuration";
  const count = (r: Rig, path: string) => r.provider.requests.filter((p) => p === path).length;

  test("discovery and the keys are kept an hour, with one request under way however many ask, and a failure is not kept", async () => {
    const r = rig();
    await Promise.all(Array.from({ length: 8 }, () => trip(r)));
    assert.deepEqual([count(r, discovery), count(r, "/jwks")], [1, 1]);
    r.clock.now += 3_599_999;
    await trip(r);
    assert.deepEqual([count(r, discovery), count(r, "/jwks")], [1, 1]);
    r.clock.now += 1;
    await trip(r);
    assert.deepEqual([count(r, discovery), count(r, "/jwks")], [2, 2]);

    const flaky = rig((p) => (p.lies = { discovery: { issuer: "https://evil.example.com" } }));
    assert.equal(await refusal(trip(flaky)), "wrong_discovery_issuer");
    flaky.provider.lies = {};
    assert.equal(await refusal(trip(flaky)), "nothing");
  });

  test("a key ID not seen yet has the keys fetched again, at most every 30 seconds", async () => {
    const r = rig();
    await trip(r);
    // The provider changes its key: the new one is under a new ID.
    const rolled = { ...KEYS.stranger.publicKey.export({ format: "jwk" }), kid: "new" };
    r.provider.lies = { header: { kid: "new" }, key: "stranger", jwks: { keys: [rolled] } };
    r.clock.now += 29_999;
    assert.equal(await refusal(trip(r)), "no_key");
    assert.equal(count(r, "/jwks"), 1);
    r.clock.now += 1;
    assert.deepEqual(await Promise.all([refusal(trip(r)), refusal(trip(r))]), ["nothing", "nothing"], "the second waits for the fetch the first began");
    assert.equal(count(r, "/jwks"), 2);
    r.provider.lies = { header: { kid: "made-up" } };
    for (let i = 0; i < 5; i++) assert.equal(await refusal(trip(r)), "no_key");
    assert.equal(count(r, "/jwks"), 2);
  });

  const failing = { instead: { "/jwks": () => ({ status: 503, text: "" }) } };

  test("a fetch of the keys that failed counts for the 30 seconds too, and the ones held work meanwhile", async () => {
    const r = rig();
    await trip(r);
    const rolled = { header: { kid: "new" }, key: "stranger" } as const;
    r.provider.lies = { ...rolled, ...failing };
    r.clock.now += 30_000;
    assert.equal(await refusal(trip(r)), "bad_keys");
    for (let i = 0; i < 3; i++) {
      r.clock.now += 1_000;
      assert.equal(await refusal(trip(r)), "no_key");
    }
    assert.equal(count(r, "/jwks"), 2);
    r.provider.lies = {};
    assert.equal(await refusal(trip(r)), "nothing", "a token under a key held");
    r.provider.lies = { ...rolled, jwks: { keys: [{ ...KEYS.stranger.publicKey.export({ format: "jwk" }), kid: "new" }] } };
    r.clock.now += 26_999;
    assert.equal(await refusal(trip(r)), "no_key");
    r.clock.now += 1;
    assert.equal(await refusal(trip(r)), "nothing");
    assert.equal(count(r, "/jwks"), 3);
  });

  test("with no keys held, or none an hour young, a fetch that failed is the answer for 30 seconds, and then they are asked for again", async () => {
    const r = rig((p) => (p.lies = failing));
    for (const asked of [1, 3]) {
      assert.equal(await refusal(trip(r)), "bad_keys");
      r.provider.lies = {};
      r.clock.now += 29_999;
      assert.equal(await refusal(trip(r)), "bad_keys");
      assert.equal(count(r, "/jwks"), asked);
      r.clock.now += 1;
      assert.equal(await refusal(trip(r)), "nothing");
      assert.equal(count(r, "/jwks"), asked + 1);
      r.clock.now += 3_600_000;
      r.provider.lies = failing;
    }
  });

  test("a discovery that failed is asked for again at the next start, and holds nobody off", async () => {
    const r = rig((p) => (p.lies = { instead: { [discovery]: () => ({ status: 502, text: "" }) } }));
    for (const asked of [1, 2]) {
      await assert.rejects(r.client.authorizationUrl(SECRETS), { reason: "bad_discovery" });
      assert.equal(count(r, discovery), asked);
    }
    r.provider.lies = {};
    assert.equal(await refusal(trip(r)), "nothing");
    assert.equal(count(r, discovery), 3);
  });
});

test("sameText() compares whole texts, of any length and alphabet", () => {
  assert.equal(sameText("abc", "abc"), true);
  for (const [a, b] of [["abc", "abd"], ["abc", "ab"], ["", "a"], ["é", "e"]] as const) assert.equal(sameText(a, b), false);
});
